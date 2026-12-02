import {
  type BuiltinFieldDiff,
  type CompatFieldInfo,
  deepEqualJson,
  type ModelDetail,
  type ThinkingLevelConfig,
  type UpsertProviderModelRequest,
} from "@eevee/protocol";
import { t } from "../../../lib/i18n.ts";
import { isRecord } from "../../../lib/object.ts";
import {
  cloneThinkingLevels,
  defaultThinkingLevels,
  formatJson,
  formatKeyValueLines,
  modelInputWithImage,
  normalizeHeaderObject,
  parseFiniteNumber,
  parseJsonObject,
  parseKeyValueLines,
  thinkingLevelsFromMap,
} from "../provider-utils.ts";

export const ADVANCED_KEYS = [
  "headers",
  "samplingParams",
  "promptCache",
  "inputLimits",
  "samplingParamsByThinkingLevel",
] as const;

export type AdvancedKey = (typeof ADVANCED_KEYS)[number];
export type AdvancedTextState = Record<AdvancedKey, string>;

export type CompatFieldDraft =
  | { readonly kind: "boolean"; readonly value: boolean | undefined; readonly touched?: boolean }
  | { readonly kind: "enum"; readonly value: string; readonly touched?: boolean }
  | { readonly kind: "text"; readonly text: string; readonly touched?: boolean };

export type ModelEditorCompatState = {
  readonly fields: Record<string, CompatFieldDraft>;
  readonly extras: Record<string, unknown>;
};

export type ModelEditorTarget = {
  readonly providerId: string;
  readonly providerApi?: string;
  readonly providerBaseUrl?: string;
  readonly model?: ModelDetail;
};

export type ModelEditorDraft = {
  readonly modelId: string;
  readonly name: string;
  readonly apiValue: string;
  readonly baseUrlValue: string;
  readonly apiTouched: boolean;
  readonly baseUrlTouched: boolean;
  readonly contextWindow: string;
  readonly maxTokens: string;
  readonly reasoning: boolean;
  readonly imageInput: boolean;
  readonly costInput: string;
  readonly costOutput: string;
  readonly costCacheRead: string;
  readonly costCacheWrite: string;
  readonly thinkingLevels: ThinkingLevelConfig;
  readonly compat: ModelEditorCompatState;
  readonly advancedText: AdvancedTextState;
};

export type ModelEditorPatch = Partial<
  Pick<
    ModelEditorDraft,
    | "modelId"
    | "name"
    | "apiValue"
    | "baseUrlValue"
    | "apiTouched"
    | "baseUrlTouched"
    | "contextWindow"
    | "maxTokens"
    | "reasoning"
    | "imageInput"
    | "costInput"
    | "costOutput"
    | "costCacheRead"
    | "costCacheWrite"
    | "thinkingLevels"
  >
>;

export type ModelEditorAction =
  | { readonly type: "reset"; readonly draft: ModelEditorDraft }
  | { readonly type: "patch"; readonly patch: ModelEditorPatch }
  | {
      readonly type: "setCompatBoolean";
      readonly key: string;
      readonly enabled: boolean | undefined;
    }
  | { readonly type: "setCompatEnum"; readonly key: string; readonly value: string }
  | { readonly type: "setCompatText"; readonly key: string; readonly value: string }
  | { readonly type: "setAdvancedText"; readonly key: AdvancedKey; readonly value: string }
  | {
      readonly type: "applyCandidateDiffs";
      readonly diffs: readonly BuiltinFieldDiff[];
      readonly compatFields: readonly CompatFieldInfo[];
    };

export function serializeCompatField(field: CompatFieldInfo, value: unknown): string {
  if (value === undefined) return "";
  if (field.kind === "number") return typeof value === "number" ? String(value) : String(value);
  if (field.kind === "enum") return typeof value === "string" ? value : String(value);
  if (field.kind === "stringMap") return formatKeyValueLines(value) || formatJson(value);
  if (field.kind === "json") return formatJson(value);
  return "";
}

function buildCompatState(
  rawCompat: Record<string, unknown> | undefined,
  compatFields: readonly CompatFieldInfo[],
): ModelEditorCompatState {
  const fields: Record<string, CompatFieldDraft> = {};
  const knownKeys = new Set<string>();
  for (const field of compatFields) {
    knownKeys.add(field.key);
    const raw = rawCompat?.[field.key];
    if (field.kind === "boolean") {
      fields[field.key] = {
        kind: "boolean",
        value: typeof raw === "boolean" ? raw : undefined,
      };
    } else if (field.kind === "enum") {
      fields[field.key] = {
        kind: "enum",
        value: typeof raw === "string" ? raw : "",
      };
    } else {
      fields[field.key] = {
        kind: "text",
        text: serializeCompatField(field, raw),
      };
    }
  }
  const extras: Record<string, unknown> = {};
  if (rawCompat) {
    for (const [key, value] of Object.entries(rawCompat)) {
      if (!knownKeys.has(key) && value !== undefined) {
        extras[key] = value;
      }
    }
  }
  return { fields, extras };
}

export function getCompatFieldBoolean(
  field: CompatFieldInfo,
  compat: ModelEditorCompatState,
): boolean | undefined {
  const entry = compat.fields[field.key];
  if (entry?.kind === "boolean") return entry.value;
  const extra = compat.extras[field.key];
  return typeof extra === "boolean" ? extra : undefined;
}

export function getCompatFieldEnum(field: CompatFieldInfo, compat: ModelEditorCompatState): string {
  const entry = compat.fields[field.key];
  if (entry?.kind === "enum") return entry.value;
  const extra = compat.extras[field.key];
  return typeof extra === "string" ? extra : "";
}

export function getCompatFieldText(field: CompatFieldInfo, compat: ModelEditorCompatState): string {
  const entry = compat.fields[field.key];
  if (entry?.kind === "text") return entry.text;
  return serializeCompatField(field, compat.extras[field.key]);
}

export function isCompatFieldTouched(key: string, compat: ModelEditorCompatState): boolean {
  return compat.fields[key]?.touched === true;
}

export function isCompatFieldConfigured(
  field: CompatFieldInfo,
  draft: Pick<ModelEditorDraft, "compat">,
): boolean {
  if (field.kind === "boolean") {
    return typeof getCompatFieldBoolean(field, draft.compat) === "boolean";
  }
  if (field.kind === "enum") {
    return getCompatFieldEnum(field, draft.compat).length > 0;
  }
  return getCompatFieldText(field, draft.compat).trim().length > 0;
}

export function filterCompatFields(
  fields: readonly CompatFieldInfo[],
  query: string,
  onlyConfigured: boolean,
  draft: Pick<ModelEditorDraft, "compat">,
): readonly CompatFieldInfo[] {
  const needle = query.trim().toLowerCase();
  return fields.filter((field) => {
    if (onlyConfigured && !isCompatFieldConfigured(field, draft)) return false;
    if (!needle) return true;
    return (
      field.key.toLowerCase().includes(needle) ||
      (field.note?.toLowerCase().includes(needle) ?? false)
    );
  });
}

function initialAdvancedText(model: ModelDetail | undefined): AdvancedTextState {
  return {
    headers: formatJson(model?.headers),
    samplingParams: formatJson(model?.samplingParams),
    promptCache: formatJson(model?.promptCache),
    inputLimits: formatJson(model?.inputLimits),
    samplingParamsByThinkingLevel: formatJson(model?.samplingParamsByThinkingLevel),
  };
}

function costNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function createModelEditorDraft(
  target: ModelEditorTarget,
  compatSchemas: Readonly<Record<string, readonly CompatFieldInfo[]>>,
): ModelEditorDraft {
  const model = target.model;
  const effectiveApi = model?.api ?? target.providerApi ?? "";
  const apiValue =
    model?.isCustom && model.api && model.api !== target.providerApi ? model.api : "";
  const baseUrlValue =
    model?.isCustom && model.baseUrl && model.baseUrl !== target.providerBaseUrl
      ? model.baseUrl
      : "";
  const rawCompat = isRecord(model?.compat) ? model.compat : undefined;
  return {
    modelId: model?.id ?? "",
    name: model?.name ?? "",
    apiValue,
    baseUrlValue,
    apiTouched: false,
    baseUrlTouched: false,
    contextWindow: String(model?.contextWindow ?? 128000),
    maxTokens: String(model?.maxTokens ?? 8192),
    reasoning: model?.reasoning ?? false,
    imageInput: model?.input.includes("image") ?? false,
    costInput: String(model?.cost.input ?? 0),
    costOutput: String(model?.cost.output ?? 0),
    costCacheRead: String(model?.cost.cacheRead ?? 0),
    costCacheWrite: String(model?.cost.cacheWrite ?? 0),
    thinkingLevels: model ? cloneThinkingLevels(model.thinkingLevels) : defaultThinkingLevels(),
    compat: buildCompatState(rawCompat, compatSchemas[effectiveApi] ?? []),
    advancedText: initialAdvancedText(model),
  };
}

export function applyCandidateDiffs(
  draft: ModelEditorDraft,
  diffs: readonly BuiltinFieldDiff[],
  compatFields: readonly CompatFieldInfo[],
): ModelEditorDraft {
  let next = draft;
  for (const diff of diffs) {
    if (!diff.applicable) continue;
    const value = diff.value;
    if (diff.field === "name" && typeof value === "string") {
      next = { ...next, name: value };
    } else if (diff.field === "reasoning" && typeof value === "boolean") {
      next = { ...next, reasoning: value };
    } else if (diff.field === "contextWindow" && typeof value === "number") {
      next = { ...next, contextWindow: String(value) };
    } else if (diff.field === "maxTokens" && typeof value === "number") {
      next = { ...next, maxTokens: String(value) };
    } else if (diff.field === "input" && Array.isArray(value)) {
      next = { ...next, imageInput: value.includes("image") };
    } else if (diff.field === "cost" && isRecord(value)) {
      const input = costNumber(value.input);
      const output = costNumber(value.output);
      const cacheRead = costNumber(value.cacheRead);
      const cacheWrite = costNumber(value.cacheWrite);
      next = {
        ...next,
        ...(input === undefined ? {} : { costInput: String(input) }),
        ...(output === undefined ? {} : { costOutput: String(output) }),
        ...(cacheRead === undefined ? {} : { costCacheRead: String(cacheRead) }),
        ...(cacheWrite === undefined ? {} : { costCacheWrite: String(cacheWrite) }),
      };
    } else if (diff.field === "thinkingLevelMap") {
      next = { ...next, thinkingLevels: thinkingLevelsFromMap(value) };
    } else if (diff.field === "compat") {
      const nextCompat = isRecord(value) ? value : undefined;
      next = {
        ...next,
        compat: buildCompatState(nextCompat, compatFields),
      };
    } else if (
      diff.field === "inputLimits" ||
      diff.field === "promptCache" ||
      diff.field === "samplingParams" ||
      diff.field === "samplingParamsByThinkingLevel"
    ) {
      next = {
        ...next,
        advancedText: {
          ...next.advancedText,
          [diff.field]: formatJson(value),
        },
      };
    }
  }
  return next;
}

export function modelEditorReducer(
  state: ModelEditorDraft,
  action: ModelEditorAction,
): ModelEditorDraft {
  switch (action.type) {
    case "reset":
      return action.draft;
    case "patch":
      return { ...state, ...action.patch };
    case "setCompatBoolean":
      return {
        ...state,
        compat: {
          ...state.compat,
          fields: {
            ...state.compat.fields,
            [action.key]: { kind: "boolean", value: action.enabled, touched: true },
          },
        },
      };
    case "setCompatEnum":
      return {
        ...state,
        compat: {
          ...state.compat,
          fields: {
            ...state.compat.fields,
            [action.key]: { kind: "enum", value: action.value, touched: true },
          },
        },
      };
    case "setCompatText":
      return {
        ...state,
        compat: {
          ...state.compat,
          fields: {
            ...state.compat.fields,
            [action.key]: { kind: "text", text: action.value, touched: true },
          },
        },
      };
    case "setAdvancedText":
      return {
        ...state,
        advancedText: { ...state.advancedText, [action.key]: action.value },
      };
    case "applyCandidateDiffs":
      return applyCandidateDiffs(state, action.diffs, action.compatFields);
  }
}

function normalizeDraftForComparison(draft: ModelEditorDraft) {
  const compatEntries: Record<string, unknown> = { ...draft.compat.extras };
  for (const [key, entry] of Object.entries(draft.compat.fields)) {
    if (entry.kind === "boolean") {
      if (entry.value !== undefined) compatEntries[key] = entry.value;
    } else if (entry.kind === "enum") {
      if (entry.value !== "") compatEntries[key] = entry.value;
    } else {
      const trimmed = entry.text.trim();
      if (trimmed !== "") compatEntries[key] = trimmed;
    }
  }
  return {
    modelId: draft.modelId.trim(),
    name: draft.name.trim(),
    apiValue: draft.apiValue.trim(),
    baseUrlValue: draft.baseUrlValue.trim(),
    contextWindow: draft.contextWindow.trim(),
    maxTokens: draft.maxTokens.trim(),
    reasoning: draft.reasoning,
    imageInput: draft.imageInput,
    costInput: draft.costInput.trim(),
    costOutput: draft.costOutput.trim(),
    costCacheRead: draft.costCacheRead.trim(),
    costCacheWrite: draft.costCacheWrite.trim(),
    thinkingLevels: draft.thinkingLevels,
    compat: compatEntries,
    advancedText: Object.fromEntries(
      ADVANCED_KEYS.map((key) => [key, draft.advancedText[key].trim()]),
    ),
  };
}

export function hasModelDraftChanges(
  initialDraft: ModelEditorDraft,
  currentDraft: ModelEditorDraft,
): boolean {
  return !deepEqualJson(
    normalizeDraftForComparison(initialDraft),
    normalizeDraftForComparison(currentDraft),
  );
}

type CostKey = "input" | "output" | "cacheRead" | "cacheWrite";

function buildCompatPayload(
  draft: ModelEditorDraft,
  compatFields: readonly CompatFieldInfo[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...draft.compat.extras };
  for (const field of compatFields) {
    if (field.kind === "boolean") {
      const val = getCompatFieldBoolean(field, draft.compat);
      if (typeof val === "boolean") next[field.key] = val;
      else delete next[field.key];
    } else if (field.kind === "enum") {
      const val = getCompatFieldEnum(field, draft.compat);
      if (val) next[field.key] = val;
      else delete next[field.key];
    } else {
      const raw = getCompatFieldText(field, draft.compat);
      if (!raw.trim()) {
        delete next[field.key];
      } else if (field.kind === "number") {
        next[field.key] = parseFiniteNumber(raw, `compat.${field.key}`);
      } else if (field.kind === "stringMap") {
        const parsed = parseKeyValueLines(raw, `compat.${field.key}`);
        if (parsed) next[field.key] = parsed;
        else delete next[field.key];
      } else {
        const parsed = parseJsonObject(raw, `compat.${field.key}`);
        if (parsed) next[field.key] = parsed;
        else delete next[field.key];
      }
    }
  }
  return next;
}

export function buildModelUpsertRequest(
  target: ModelEditorTarget,
  draft: ModelEditorDraft,
  compatFields: readonly CompatFieldInfo[],
): UpsertProviderModelRequest {
  const model = target.model;
  const isCreate = model === undefined;
  const isCustom = isCreate || model.isCustom;
  const effectiveApi = (draft.apiValue.trim() || model?.api || target.providerApi || "").trim();

  const trimmedId = draft.modelId.trim();
  if (!trimmedId) throw new Error(t("modelEditor.error.emptyId"));
  if (isCreate && !effectiveApi) throw new Error(t("modelEditor.error.missingApi"));

  const nextContextWindow = parseFiniteNumber(
    draft.contextWindow,
    t("modelEditor.error.contextWindow"),
  );
  const nextMaxTokens = parseFiniteNumber(draft.maxTokens, t("modelEditor.error.maxTokens"));
  const fullCost: Record<CostKey, number> = {
    input: parseFiniteNumber(draft.costInput, t("modelEditor.error.costInput")),
    output: parseFiniteNumber(draft.costOutput, t("modelEditor.error.costOutput")),
    cacheRead: parseFiniteNumber(draft.costCacheRead, t("modelEditor.error.costCacheRead")),
    cacheWrite: parseFiniteNumber(draft.costCacheWrite, t("modelEditor.error.costCacheWrite")),
  };

  const input: UpsertProviderModelRequest = {};
  if (isCreate) input.id = trimmedId;

  const trimmedName = draft.name.trim();
  if (isCreate) input.name = trimmedName || trimmedId;
  else if (trimmedName !== (model?.name ?? "")) input.name = trimmedName ? trimmedName : null;

  if (isCustom) {
    const trimmedApi = draft.apiValue.trim();
    const trimmedBaseUrl = draft.baseUrlValue.trim();
    if (isCreate) {
      if (trimmedApi) input.api = trimmedApi;
      if (trimmedBaseUrl) input.baseUrl = trimmedBaseUrl;
    } else {
      if (draft.apiTouched) input.api = trimmedApi ? trimmedApi : null;
      if (draft.baseUrlTouched) input.baseUrl = trimmedBaseUrl ? trimmedBaseUrl : null;
    }
  }

  if (isCreate || draft.reasoning !== model?.reasoning) input.reasoning = draft.reasoning;
  const initialInput = model?.input ?? ["text"];
  const nextInput = modelInputWithImage(draft.imageInput);
  if (isCreate || !deepEqualJson(nextInput, initialInput)) input.input = nextInput;
  if (isCreate || nextContextWindow !== model?.contextWindow) {
    input.contextWindow = nextContextWindow;
  }
  if (isCreate || nextMaxTokens !== model?.maxTokens) input.maxTokens = nextMaxTokens;

  const initialCost: Record<CostKey, number> = {
    input: model?.cost.input ?? 0,
    output: model?.cost.output ?? 0,
    cacheRead: model?.cost.cacheRead ?? 0,
    cacheWrite: model?.cost.cacheWrite ?? 0,
  };
  const costChanged = !deepEqualJson(fullCost, initialCost);
  if (isCreate || (costChanged && isCustom)) {
    input.cost = fullCost;
  } else if (costChanged) {
    const patch: Partial<Record<CostKey, number>> = {};
    for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      if (!Object.is(fullCost[key], initialCost[key])) patch[key] = fullCost[key];
    }
    input.cost = patch;
  }

  if (isCreate || !deepEqualJson(draft.thinkingLevels, model?.thinkingLevels)) {
    input.thinkingLevels = draft.thinkingLevels;
  }

  const initialCompat = isRecord(model?.compat) ? model.compat : {};
  const nextCompat = buildCompatPayload(draft, compatFields);
  if (isCreate) {
    if (Object.keys(nextCompat).length > 0) input.compat = nextCompat;
  } else if (!deepEqualJson(nextCompat, initialCompat)) {
    input.compat = Object.keys(nextCompat).length > 0 ? nextCompat : null;
  }

  for (const key of ADVANCED_KEYS) {
    const parsed = parseJsonObject(draft.advancedText[key], key);
    const initialValue = model?.[key];
    if (isCreate) {
      if (parsed !== undefined) {
        if (key === "headers") input.headers = normalizeHeaderObject(parsed, "headers");
        else input[key] = parsed;
      }
    } else if (!deepEqualJson(parsed, initialValue)) {
      if (parsed === undefined) input[key] = null;
      else if (key === "headers") input.headers = normalizeHeaderObject(parsed, "headers");
      else input[key] = parsed;
    }
  }

  return input;
}
