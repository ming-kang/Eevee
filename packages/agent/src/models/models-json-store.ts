import { readFile, rm } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  format,
  modify,
  type ParseError,
  parseTree,
  type SyntaxKind,
} from "jsonc-parser";
import { withFileLock, writeFileAtomic } from "../shared/file-lock.ts";
import { isEnoent, isRecord } from "../shared/guards.ts";
import {
  type ModelEntryConfig,
  type ModelOverrideConfig,
  type ModelsConfig,
  type ProviderConfig,
  parseModelsConfig,
  parseModelsConfigValue,
} from "./model-config.ts";
import {
  type ComposeOptions,
  type PreparedModelsConfig,
  prepareModelsConfig,
} from "./provider-composer.ts";

type Mutable<T> = T extends object ? { -readonly [K in keyof T]: Mutable<T[K]> } : T;

type MutableModelsConfig = Mutable<ModelsConfig>;
export type ProviderConfigPatch = {
  [K in keyof ProviderConfig]?: ProviderConfig[K] | null;
};
export type ModelEntryPatch = {
  [K in Exclude<keyof ModelEntryConfig, "id">]?: ModelEntryConfig[K] | null;
};
export type ModelOverridePatch = {
  [K in keyof ModelOverrideConfig]?: ModelOverrideConfig[K] | null;
};

type ModelsJsonDocument = {
  readonly exists: boolean;
  readonly config: ModelsConfig;
  readonly rawText: string;
};

async function readOptionalRawText(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

export async function readModelsJsonDocument(filePath: string): Promise<ModelsJsonDocument> {
  const rawText = await readOptionalRawText(filePath);
  if (rawText === undefined) {
    return { exists: false, config: { providers: {} }, rawText: "" };
  }
  return { exists: true, config: parseModelsConfig(rawText), rawText };
}

function pruneDraft(draft: MutableModelsConfig): void {
  for (const [providerId, provider] of Object.entries(draft.providers)) {
    if (provider.modelOverrides && Object.keys(provider.modelOverrides).length === 0) {
      delete provider.modelOverrides;
    }
    if (provider.models && provider.models.length === 0) delete provider.models;
    if (Object.keys(provider).length === 0) delete draft.providers[providerId];
  }
}

const JSON_SCAN_STRING: SyntaxKind.StringLiteral = 10;
const JSON_SCAN_EOF: SyntaxKind.EOF = 17;

function formattingOptions(text: string): {
  readonly insertSpaces: boolean;
  readonly tabSize: number;
  readonly eol: string;
} {
  const scanner = createScanner(text, false);
  let insertSpaces = true;
  let tabSize = 2;
  let token = scanner.scan();
  while (token !== JSON_SCAN_EOF) {
    if (token === JSON_SCAN_STRING && scanner.getTokenStartLine() > 0) {
      const column = scanner.getTokenStartCharacter();
      if (column > 0) {
        const lineStart = text.lastIndexOf("\n", scanner.getTokenOffset()) + 1;
        const indentation = text.slice(lineStart, scanner.getTokenOffset());
        if (indentation.includes("\t")) {
          insertSpaces = false;
          tabSize = 1;
        } else if (/^ +$/.test(indentation)) {
          tabSize = indentation.length;
        }
        break;
      }
    }
    token = scanner.scan();
  }
  return { insertSpaces, tabSize, eol: text.includes("\r\n") ? "\r\n" : "\n" };
}

function applyValueEdit(
  text: string,
  path: readonly (string | number)[],
  value: unknown,
  options: ReturnType<typeof formattingOptions>,
  isArrayInsertion = false,
): string {
  return applyEdits(
    text,
    modify(text, [...path], value, {
      formattingOptions: options,
      ...(isArrayInsertion ? { isArrayInsertion: true } : {}),
    }),
  );
}

function applyMinimalEdits(
  originalText: string,
  before: unknown,
  after: unknown,
  options: ReturnType<typeof formattingOptions>,
): string {
  let text = originalText;

  function visit(path: readonly (string | number)[], left: unknown, right: unknown): void {
    if (isDeepStrictEqual(left, right)) return;
    if (Array.isArray(left) && Array.isArray(right)) {
      if (left.length === right.length) {
        for (let index = 0; index < left.length; index++) {
          visit([...path, index], left[index], right[index]);
        }
        return;
      }
      if (
        right.length > left.length &&
        left.every((entry, index) => isDeepStrictEqual(entry, right[index]))
      ) {
        for (let index = left.length; index < right.length; index++) {
          text = applyValueEdit(text, [...path, index], right[index], options, true);
        }
        return;
      }
      text = applyValueEdit(text, path, right, options);
      return;
    }
    if (isRecord(left) && isRecord(right)) {
      const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
      for (const key of keys) {
        visit([...path, key], left[key], right[key]);
      }
      return;
    }
    text = applyValueEdit(text, path, right, options);
  }

  visit([], before, after);
  return text;
}

async function backupExists(filePath: string): Promise<boolean> {
  return (await readOptionalRawText(`${filePath}.bak`)) !== undefined;
}

async function commitModelsJson<T>(
  filePath: string,
  build: () => Promise<{
    readonly result: T;
    readonly nextText?: string;
    readonly existingRawText?: string;
    readonly applyUnchanged?: boolean;
  }>,
  apply?: (result: T) => Promise<void>,
): Promise<T> {
  return withFileLock(filePath, async () => {
    const { result, nextText, existingRawText, applyUnchanged } = await build();
    if (nextText === undefined) {
      if (applyUnchanged) await apply?.(result);
      return result;
    }
    if (existingRawText !== undefined && !(await backupExists(filePath))) {
      await writeFileAtomic(`${filePath}.bak`, existingRawText, 0o600);
    }
    await writeFileAtomic(filePath, nextText, 0o600);
    try {
      await apply?.(result);
    } catch (error) {
      if (existingRawText === undefined) await rm(filePath, { force: true });
      else await writeFileAtomic(filePath, existingRawText, 0o600);
      throw error;
    }
    return result;
  });
}

export type ModelsMutation<T = void> = (draft: MutableModelsConfig) => T;

export async function mutateModelsJson<T>(
  filePath: string,
  mutator: ModelsMutation<T>,
  options?: ComposeOptions & { apply?: (prepared: PreparedModelsConfig) => Promise<void> },
): Promise<{ prepared: PreparedModelsConfig; value: T }> {
  return commitModelsJson(
    filePath,
    async () => {
      const document = await readModelsJsonDocument(filePath);
      const draft = structuredClone(document.config) as MutableModelsConfig;
      const value = mutator(draft);
      pruneDraft(draft);
      const candidate = parseModelsConfigValue(draft);
      let cached: PreparedModelsConfig | undefined;
      const result = {
        get prepared(): PreparedModelsConfig {
          cached ??= prepareModelsConfig(candidate, options);
          return cached;
        },
        value,
      };
      if (isDeepStrictEqual(document.config, candidate)) return { result };

      let nextText: string;
      if (!document.exists || document.rawText.trim().length === 0) {
        const compact = JSON.stringify(candidate);
        const options = { insertSpaces: true, tabSize: 2, eol: "\n" };
        nextText = `${applyEdits(compact, format(compact, undefined, options))}\n`;
      } else {
        const bom = document.rawText.charCodeAt(0) === 0xfeff ? "\ufeff" : "";
        const body = bom ? document.rawText.slice(1) : document.rawText;
        nextText =
          bom + applyMinimalEdits(body, document.config, candidate, formattingOptions(body));
      }

      const parseErrors: ParseError[] = [];
      const tree = parseTree(
        nextText.charCodeAt(0) === 0xfeff ? nextText.slice(1) : nextText,
        parseErrors,
        { allowTrailingComma: true },
      );
      if (!tree || parseErrors.length > 0 || !findNodeAtLocation(tree, ["providers"])) {
        throw new Error(
          "Refusing to write models.json: generated document has no providers object",
        );
      }

      return {
        result,
        nextText,
        existingRawText: document.exists ? document.rawText : undefined,
      };
    },
    async ({ prepared }) => options?.apply?.(prepared),
  );
}

function parseReplaceableConfig(rawText: string | undefined): ModelsConfig | undefined {
  if (rawText === undefined) return undefined;
  try {
    return parseModelsConfig(rawText);
  } catch {
    return undefined;
  }
}

export async function writeModelsJsonFile(
  filePath: string,
  build: (current: ModelsConfig | undefined) => ModelsConfig,
  options?: ComposeOptions & {
    stage?: (text: string) => void;
    apply?: (prepared: PreparedModelsConfig) => Promise<void>;
  },
): Promise<PreparedModelsConfig> {
  return commitModelsJson(
    filePath,
    async () => {
      const existingRawText = await readOptionalRawText(filePath);
      const config = build(parseReplaceableConfig(existingRawText));
      const prepared = prepareModelsConfig(parseModelsConfigValue(config), options);
      const nextText = `${JSON.stringify(prepared.config, null, 2)}\n`;
      if (nextText === existingRawText) return { result: prepared, applyUnchanged: true };
      options?.stage?.(nextText);
      return { result: prepared, nextText, existingRawText };
    },
    options?.apply,
  );
}

function applyPatch<T extends object>(
  target: T,
  patch: Partial<{ [K in keyof T]: T[K] | null }>,
): void {
  const record = target as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete record[key];
    } else if (value !== undefined) {
      record[key] = value;
    }
  }
}

function draftProvider(draft: MutableModelsConfig, id: string) {
  draft.providers[id] ??= {};
  return draft.providers[id];
}

function draftModels(draft: MutableModelsConfig, providerId: string) {
  const provider = draftProvider(draft, providerId);
  provider.models ??= [];
  return provider.models;
}

export function upsertProviderConfig(
  providerId: string,
  patch: ProviderConfigPatch,
): ModelsMutation {
  return (draft) => {
    applyPatch<ProviderConfig>(draftProvider(draft, providerId), patch);
  };
}

export function deleteProviderConfig(providerId: string): ModelsMutation {
  return (draft) => {
    delete draft.providers[providerId];
  };
}

export function patchCustomModel(
  providerId: string,
  modelId: string,
  patch: ModelEntryPatch,
): ModelsMutation {
  return (draft) => {
    const models = draftModels(draft, providerId);
    let model = models.find((entry) => entry.id === modelId);
    if (!model) {
      model = { id: modelId };
      models.push(model);
    }
    applyPatch<ModelEntryConfig>(model, patch);
  };
}

export function importCustomModels(
  providerId: string,
  models: readonly ModelEntryConfig[],
): ModelsMutation<number> {
  return (draft) => {
    const entries = draftModels(draft, providerId);
    const ids = new Set(entries.map((entry) => entry.id));
    const before = entries.length;
    for (const model of models) {
      if (ids.has(model.id)) continue;
      ids.add(model.id);
      entries.push(structuredClone(model) as Mutable<ModelEntryConfig>);
    }
    return entries.length - before;
  };
}

export function deleteCustomModel(providerId: string, modelId: string): ModelsMutation {
  return (draft) => {
    const provider = draft.providers[providerId];
    if (!provider?.models) return;
    provider.models = provider.models.filter((model) => model.id !== modelId);
  };
}

export function upsertModelOverride(
  providerId: string,
  modelId: string,
  override: ModelOverridePatch,
): ModelsMutation {
  return (draft) => {
    const provider = draftProvider(draft, providerId);
    provider.modelOverrides ??= {};
    const overrides = provider.modelOverrides;
    overrides[modelId] ??= {};
    const current = overrides[modelId];
    applyPatch<ModelOverrideConfig>(current, override);
    if (!Object.keys(current).length) delete overrides[modelId];
  };
}

export function deleteModelOverride(providerId: string, modelId: string): ModelsMutation {
  return (draft) => {
    const provider = draft.providers[providerId];
    delete provider?.modelOverrides?.[modelId];
  };
}
