import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { clampThinkingLevel, type Models } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { isEnoent } from "@eevee/agent";
import { type ModelRuntime, ModelsConfigError, parseModelsConfig } from "@eevee/agent/models";
import { type ProjectLimits, resolveProjectLimits } from "@eevee/core";
import { normalizeMcpServerMap, parseMcpConfig } from "@eevee/mcp";
import {
  AGENT_ROLES,
  type ConfigBundle,
  ConfigBundleSchema,
  DEFAULT_MODEL_PROFILE_PRESETS,
  type EngineSettings,
  type EngineSettingsPatch,
  EngineSettingsPatchSchema,
  EngineSettingsSchema,
  type ModelProfilesDocument,
  ModelProfilesDocumentSchema,
  type ModelSlots,
  type ModelsConfigInput,
  type ProjectId,
  parseConfigBackup,
  parseWithSchema,
  type SkillPolicyMap,
  SkillPolicyMapSchema,
  type ToolsSettings,
} from "@eevee/protocol";
import {
  redactEngineSettings,
  redactMcpServerMap,
  redactModelsConfig,
  restoreEngineSettings,
  restoreMcpServerMap,
  restoreModelsConfig,
  toModelsConfigInput,
} from "./config-redaction.ts";
import type { DataDirLayout } from "./data-dir.ts";
import { EngineError, guardAsync, guardSync } from "./engine-error.ts";
import {
  getMcpServersRecord,
  KV_MCP_SERVERS,
  McpServersMapSchema,
  pruneOrphanProjectMcpOverrides,
} from "./mcp-config.ts";
import { normalizeNetworkProxy } from "./network-proxy.ts";
import type { KeyedSerialQueue } from "./serial-queue.ts";
import { type EngineStore, KV_PENDING_IMPORT, mergeToolsSettings } from "./store.ts";

export const KV_SETTINGS = "settings";
const KV_MODEL_PROFILES = "model_profiles";
export const KV_SKILLS_POLICY = "skills_policy";

type EngineDefaults = {
  readonly defaultModelSlots?: ModelSlots;
  readonly maxActiveWorkers?: number;
  readonly backgroundAfterMs?: number;
  readonly routerContextTokens?: number;
  readonly workerContextTokens?: number;
};

export function readEngineSettings(store: EngineStore): EngineSettings {
  return store.getKvParsed(KV_SETTINGS, EngineSettingsSchema) ?? {};
}

export function readModelProfiles(store: EngineStore): ModelProfilesDocument {
  return store.getKvParsed(KV_MODEL_PROFILES, ModelProfilesDocumentSchema) ?? { profiles: [] };
}

export function readGlobalSkillsPolicy(store: EngineStore): SkillPolicyMap {
  return store.getKvParsed(KV_SKILLS_POLICY, SkillPolicyMapSchema) ?? {};
}

export function effectiveSkillsPolicy(store: EngineStore, projectId: ProjectId): SkillPolicyMap {
  const globalPolicy = readGlobalSkillsPolicy(store);
  const projectPolicy = store.getProjectSkillsPolicy(projectId);
  if (projectPolicy === undefined) return globalPolicy;
  return { ...globalPolicy, ...projectPolicy };
}

function mergeModelSlots(
  base: ModelSlots | undefined,
  patch: EngineSettingsPatch["models"],
): ModelSlots | undefined {
  if (patch === null) return undefined;
  if (patch === undefined) return base;
  const slots = { ...base };
  for (const role of AGENT_ROLES) {
    const model = patch[role];
    if (model === null) delete slots[role];
    else if (model !== undefined) slots[role] = model;
  }
  return slots.router || slots.worker ? slots : undefined;
}

function mergeEngineSettings(current: EngineSettings, patch: EngineSettingsPatch): EngineSettings {
  const next = { ...current };
  if (patch.maxActiveWorkers !== undefined) next.maxActiveWorkers = patch.maxActiveWorkers;
  if (patch.backgroundAfterMs !== undefined) next.backgroundAfterMs = patch.backgroundAfterMs;
  for (const key of ["routerContextTokens", "workerContextTokens"] as const) {
    if (patch[key] === null) delete next[key];
    else if (patch[key] !== undefined) next[key] = patch[key];
  }
  const models = mergeModelSlots(current.models, patch.models);
  if (models) next.models = models;
  else delete next.models;
  if (patch.tools === null) delete next.tools;
  else if (patch.tools)
    next.tools =
      patch.merge === false ? patch.tools : mergeToolsSettings(current.tools, patch.tools);
  if (patch.routerInstructions !== undefined) {
    if (patch.routerInstructions?.trim()) next.routerInstructions = patch.routerInstructions;
    else delete next.routerInstructions;
  }
  if (patch.proxy === null) delete next.proxy;
  else if (patch.proxy) next.proxy = normalizeNetworkProxy(patch.proxy);
  return next;
}

function normalizeEngineSettings(settings: EngineSettings): EngineSettings {
  return settings.proxy === undefined
    ? settings
    : { ...settings, proxy: normalizeNetworkProxy(settings.proxy) };
}

function putModelProfiles(store: EngineStore, doc: ModelProfilesDocument): ModelProfilesDocument {
  const validated = parseWithSchema(ModelProfilesDocumentSchema, doc, "ModelProfilesDocument");
  store.setKv(KV_MODEL_PROFILES, validated);
  return validated;
}

function patchEngineSettings(store: EngineStore, patch: EngineSettingsPatch): EngineSettings {
  const validated = parseWithSchema(EngineSettingsPatchSchema, patch, "EngineSettingsPatch");
  const next = mergeEngineSettings(readEngineSettings(store), validated);
  store.setKv(KV_SETTINGS, next);
  return next;
}

function putEngineSettings(store: EngineStore, next: EngineSettings): EngineSettings {
  const validated = normalizeEngineSettings(
    parseWithSchema(EngineSettingsSchema, next, "EngineSettings"),
  );
  store.setKv(KV_SETTINGS, validated);
  return validated;
}

type EngineKnobsSnapshot = {
  readonly modelSlots: ModelSlots;
  readonly limits: ProjectLimits;
  readonly tools?: ToolsSettings;
  readonly routerInstructions?: string;
};

export type EngineKnobs = {
  current(): EngineKnobsSnapshot;
  modelProfiles(): ModelProfilesDocument;
};

export function engineKnobs(
  store: EngineStore,
  defaults: EngineDefaults,
  models: () => Models,
): EngineKnobs {
  let cachedRev = -1;
  let cachedSnapshot: EngineKnobsSnapshot | undefined;
  const current = () => {
    const rev = store.revision;
    if (cachedSnapshot !== undefined && cachedRev === rev) return cachedSnapshot;
    const settings = readEngineSettings(store);
    cachedSnapshot = {
      modelSlots: mergeModelSlots(defaults.defaultModelSlots, settings.models) ?? {},
      limits: resolveProjectLimits(defaults, settings),
      tools: settings.tools,
      routerInstructions: settings.routerInstructions,
    };
    cachedRev = rev;
    return cachedSnapshot;
  };
  return {
    current,
    modelProfiles: () => {
      const profiles = store.getKvParsed(KV_MODEL_PROFILES, ModelProfilesDocumentSchema);
      if (profiles) return profiles;
      const slots = current().modelSlots;
      const choice = slots.worker ?? slots.router;
      const model = choice && models().getModel(choice.provider, choice.modelId);
      if (model === undefined) return { profiles: [] };
      return {
        profiles: DEFAULT_MODEL_PROFILE_PRESETS.map((preset) => ({
          ...preset,
          model: {
            provider: model.provider,
            modelId: model.id,
            ...(model.reasoning
              ? {
                  thinkingLevel: clampThinkingLevel(
                    model,
                    preset.id === "Quick" ? "low" : preset.id === "Precise" ? "high" : "medium",
                  ),
                }
              : {}),
          },
        })),
      };
    },
  };
}

type ExportConfigOptions = {
  readonly includeSecrets?: boolean;
};

type ExportConfigDeps = {
  readonly layout: DataDirLayout;
  readonly store: EngineStore;
};

async function exportEngineConfig(
  deps: ExportConfigDeps,
  opts?: ExportConfigOptions,
): Promise<ConfigBundle> {
  const includeSecrets = opts?.includeSecrets === true;
  let modelsConfig: ModelsConfigInput | undefined;
  try {
    const text = await readFile(deps.layout.modelsFile, "utf8");
    const parsed = parseModelsConfig(text);
    modelsConfig = includeSecrets ? toModelsConfigInput(parsed) : redactModelsConfig(parsed);
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }
  const skillsPolicy = deps.store.getKvParsed(KV_SKILLS_POLICY, SkillPolicyMapSchema);
  const rawMcpServers = getMcpServersRecord(deps.store);
  const mcpServers = includeSecrets ? rawMcpServers : redactMcpServerMap(rawMcpServers);
  const settings = readEngineSettings(deps.store);
  return {
    version: 1,
    settings: includeSecrets ? settings : redactEngineSettings(settings),
    modelProfiles: readModelProfiles(deps.store),
    mcpServers,
    ...(skillsPolicy === undefined ? {} : { skillsPolicy }),
    ...(modelsConfig === undefined ? {} : { modelsConfig }),
  };
}

export type ConfigMutationDeps = {
  readonly mutationQueue: KeyedSerialQueue;
  readonly assertOpen: () => void;
  readonly configApplied: (projectId?: ProjectId) => Promise<void>;
};

type ImportConfigDeps = ExportConfigDeps &
  ConfigMutationDeps & {
    readonly modelRuntime: ModelRuntime;
  };

export function enqueueConfigMutation<T>(
  deps: Pick<ConfigMutationDeps, "mutationQueue" | "assertOpen">,
  run: () => Promise<T>,
): Promise<T> {
  return deps.mutationQueue.enqueue("config", async () => {
    deps.assertOpen();
    return run();
  });
}

export async function commitConfig<T>(
  deps: ConfigMutationDeps,
  projectId: ProjectId | undefined,
  commit: () => T,
): Promise<Awaited<T>> {
  const { value, applied } = await enqueueConfigMutation(deps, async () => {
    const value = commit();
    return { value, applied: deps.configApplied(projectId) };
  });
  const [result] = await Promise.all([value, applied]);
  deps.assertOpen();
  return result;
}

const PendingImportSchema = obj({ modelsHash: str(), config: ConfigBundleSchema });

function modelsHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function commitImport(store: EngineStore, config: ConfigBundle): void {
  store.transaction(() => {
    store.setKv(KV_SETTINGS, config.settings);
    store.setKv(KV_MODEL_PROFILES, config.modelProfiles);
    if (config.skillsPolicy === undefined) store.deleteKv(KV_SKILLS_POLICY);
    else store.setKv(KV_SKILLS_POLICY, config.skillsPolicy);
    store.setKv(KV_MCP_SERVERS, config.mcpServers);
    pruneOrphanProjectMcpOverrides(store, config.mcpServers);
    store.deleteKv(KV_PENDING_IMPORT);
  });
}

export async function recoverConfigImport(
  store: EngineStore,
  layout: DataDirLayout,
): Promise<void> {
  const pending = store.getKvParsed(KV_PENDING_IMPORT, PendingImportSchema);
  if (!pending) return;
  const text = await readFile(layout.modelsFile, "utf8").catch((error: unknown) => {
    if (!isEnoent(error)) throw error;
    return undefined;
  });
  if (text !== undefined && modelsHash(text) === pending.modelsHash) {
    commitImport(store, pending.config);
  } else {
    store.deleteKv(KV_PENDING_IMPORT);
  }
}

async function importEngineConfig(
  deps: ImportConfigDeps,
  input: ConfigBundle,
): Promise<ConfigBundle> {
  const { modelsConfig, ...config } = parseConfigBackup(input);

  return enqueueConfigMutation(deps, async () => {
    const store = deps.store;
    config.settings = normalizeEngineSettings(
      restoreEngineSettings(config.settings, readEngineSettings(store)),
    );
    const mcpServers = restoreMcpServerMap(config.mcpServers, getMcpServersRecord(store));
    const parsedMcp = parseMcpConfig({ mcpServers });
    if (parsedMcp.errors.length > 0) {
      throw new EngineError(400, "invalid_mcp_config", parsedMcp.errors.join("; "));
    }
    config.mcpServers = parseWithSchema(
      McpServersMapSchema,
      normalizeMcpServerMap(parsedMcp.servers),
      "MCP servers",
    );

    if (modelsConfig === undefined) {
      commitImport(store, config);
    } else {
      try {
        await deps.modelRuntime.replaceConfig(
          (current) => restoreModelsConfig(modelsConfig, current),
          {
            stage: (text) =>
              store.setKv(KV_PENDING_IMPORT, { modelsHash: modelsHash(text), config }),
            commit: () => commitImport(store, config),
          },
        );
      } catch (error) {
        store.deleteKv(KV_PENDING_IMPORT);
        if (error instanceof ModelsConfigError)
          throw new EngineError(400, "invalid_models_config", error.message);
        throw error;
      }
    }
    await deps.configApplied();
    return exportEngineConfig(deps);
  });
}

export type SettingsHandle = {
  get(): EngineSettings;
  patch(patch: EngineSettingsPatch): Promise<EngineSettings>;
  put(next: EngineSettings): Promise<EngineSettings>;
  getModelProfiles(): ModelProfilesDocument;
  putModelProfiles(doc: ModelProfilesDocument): Promise<ModelProfilesDocument>;
  exportConfig(opts?: ExportConfigOptions): Promise<ConfigBundle>;
  importConfig(input: ConfigBundle): Promise<ConfigBundle>;
};

export function createSettingsHandle(
  deps: ImportConfigDeps & { readonly knobs: EngineKnobs },
): SettingsHandle {
  return {
    get: guardSync(deps.assertOpen, () => readEngineSettings(deps.store)),
    patch: guardAsync(deps.assertOpen, (patch) =>
      commitConfig(deps, undefined, () => patchEngineSettings(deps.store, patch)),
    ),
    put: guardAsync(deps.assertOpen, (next) =>
      commitConfig(deps, undefined, () => putEngineSettings(deps.store, next)),
    ),
    getModelProfiles: guardSync(deps.assertOpen, deps.knobs.modelProfiles),
    putModelProfiles: guardAsync(deps.assertOpen, (doc) =>
      commitConfig(deps, undefined, () => putModelProfiles(deps.store, doc)),
    ),
    exportConfig: guardAsync(deps.assertOpen, (opts) =>
      enqueueConfigMutation(deps, () => exportEngineConfig(deps, opts)),
    ),
    importConfig: guardAsync(deps.assertOpen, (input) => importEngineConfig(deps, input)),
  };
}
