import { readFile } from "node:fs/promises";
import { clampThinkingLevel, type Models } from "@earendil-works/pi-ai";
import { isEnoent } from "@eevee/agent";
import { type ModelRuntime, ModelsConfigError, parseModelsConfig } from "@eevee/agent/models";
import { type ModelSlots, type ProjectLimits, resolveProjectLimits } from "@eevee/core";
import { normalizeMcpServerMap, parseMcpConfig } from "@eevee/mcp";
import {
  type ConfigBundle,
  DEFAULT_MODEL_PROFILE_PRESETS,
  type EngineSettings,
  type EngineSettingsPatch,
  EngineSettingsPatchSchema,
  EngineSettingsSchema,
  type ModelProfilesDocument,
  ModelProfilesDocumentSchema,
  type ModelsConfigInput,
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
  pruneOrphanProjectMcpOverrides,
} from "./mcp-config.ts";
import { normalizeNetworkProxy } from "./network-proxy.ts";
import type { KeyedSerialQueue } from "./serial-queue.ts";
import { type EngineStore, mergeModelSlots, mergeToolsSettings } from "./store.ts";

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

export function effectiveSkillsPolicy(store: EngineStore, projectId: string): SkillPolicyMap {
  const globalPolicy = readGlobalSkillsPolicy(store);
  const projectPolicy = store.getProjectSkillsPolicy(projectId);
  if (projectPolicy === undefined) return globalPolicy;
  return { ...globalPolicy, ...projectPolicy };
}

function mergeEngineSettings(
  current: EngineSettings,
  validated: EngineSettingsPatch,
): EngineSettings {
  const mergedModels = mergeModelSlots(current.models, validated.models);
  const mergedTools =
    validated.tools === null
      ? undefined
      : validated.tools !== undefined
        ? validated.merge === false
          ? validated.tools
          : mergeToolsSettings(current.tools, validated.tools)
        : current.tools;
  const nextInstructions =
    validated.routerInstructions === null
      ? undefined
      : validated.routerInstructions !== undefined
        ? validated.routerInstructions.trim().length > 0
          ? validated.routerInstructions
          : undefined
        : current.routerInstructions;
  const proxy =
    validated.proxy === null
      ? undefined
      : validated.proxy !== undefined
        ? normalizeNetworkProxy(validated.proxy)
        : current.proxy;
  const maxActiveWorkers = validated.maxActiveWorkers ?? current.maxActiveWorkers;
  const routerContextTokens =
    validated.routerContextTokens === null
      ? undefined
      : (validated.routerContextTokens ?? current.routerContextTokens);
  const workerContextTokens =
    validated.workerContextTokens === null
      ? undefined
      : (validated.workerContextTokens ?? current.workerContextTokens);
  return {
    ...(maxActiveWorkers === undefined ? {} : { maxActiveWorkers }),
    ...(validated.backgroundAfterMs !== undefined
      ? { backgroundAfterMs: validated.backgroundAfterMs }
      : current.backgroundAfterMs !== undefined
        ? { backgroundAfterMs: current.backgroundAfterMs }
        : {}),
    ...(routerContextTokens === undefined ? {} : { routerContextTokens }),
    ...(workerContextTokens === undefined ? {} : { workerContextTokens }),
    ...(mergedModels !== undefined ? { models: mergedModels } : {}),
    ...(mergedTools !== undefined ? { tools: mergedTools } : {}),
    ...(nextInstructions !== undefined ? { routerInstructions: nextInstructions } : {}),
    ...(proxy === undefined ? {} : { proxy }),
  };
}

function normalizeEngineSettings(settings: EngineSettings): EngineSettings {
  return settings.proxy === undefined
    ? settings
    : { ...settings, proxy: normalizeNetworkProxy(settings.proxy) };
}

async function putModelProfiles(
  store: EngineStore,
  doc: ModelProfilesDocument,
  configApplied: () => Promise<void>,
): Promise<ModelProfilesDocument> {
  const validated = parseWithSchema(ModelProfilesDocumentSchema, doc, "ModelProfilesDocument");
  store.setKv(KV_MODEL_PROFILES, validated);
  await configApplied();
  return validated;
}

async function patchEngineSettings(
  store: EngineStore,
  patch: EngineSettingsPatch,
  configApplied: () => Promise<void>,
): Promise<EngineSettings> {
  const validated = parseWithSchema(EngineSettingsPatchSchema, patch, "EngineSettingsPatch");
  const next = mergeEngineSettings(readEngineSettings(store), validated);
  store.setKv(KV_SETTINGS, next);
  await configApplied();
  return next;
}

async function putEngineSettings(
  store: EngineStore,
  next: EngineSettings,
  configApplied: () => Promise<void>,
): Promise<EngineSettings> {
  const validated = normalizeEngineSettings(
    parseWithSchema(EngineSettingsSchema, next, "EngineSettings"),
  );
  store.setKv(KV_SETTINGS, validated);
  await configApplied();
  return validated;
}

type EngineKnobsSnapshot = {
  readonly modelSlots: ModelSlots;
  readonly limits: ProjectLimits;
};

export type EngineKnobs = {
  current(): EngineKnobsSnapshot;
  modelProfiles(): ModelProfilesDocument;
  toolPolicy(projectId: string): ToolsSettings | undefined;
};

function resolveModelSlots(
  settingsModels: ModelSlots | undefined,
  defaults: ModelSlots | undefined,
): ModelSlots {
  const router = settingsModels?.router ?? defaults?.router;
  const worker = settingsModels?.worker ?? defaults?.worker;
  const dreamer = settingsModels?.dreamer ?? defaults?.dreamer;
  return {
    ...(router === undefined ? {} : { router }),
    ...(worker === undefined ? {} : { worker }),
    ...(dreamer === undefined ? {} : { dreamer }),
  };
}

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
    const settings = store.getKvReadonly(KV_SETTINGS, EngineSettingsSchema) ?? {};
    cachedSnapshot = {
      modelSlots: resolveModelSlots(settings.models, defaults.defaultModelSlots),
      limits: resolveProjectLimits(defaults, settings),
    };
    cachedRev = rev;
    return cachedSnapshot;
  };
  return {
    current,
    modelProfiles: () => {
      if (store.hasKv(KV_MODEL_PROFILES)) return readModelProfiles(store);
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
    toolPolicy: (projectId) => {
      const settings = store.getKvReadonly(KV_SETTINGS, EngineSettingsSchema) ?? {};
      return mergeToolsSettings(settings.tools, store.getProject(projectId)?.tools);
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

type ImportConfigDeps = ExportConfigDeps & {
  readonly modelRuntime: ModelRuntime;
  readonly mutationQueue: KeyedSerialQueue;
  readonly assertOpen: () => void;
  readonly configApplied: () => Promise<void>;
};

export function enqueueConfigMutation<T>(
  deps: Pick<ImportConfigDeps, "mutationQueue" | "assertOpen">,
  run: () => Promise<T>,
): Promise<T> {
  return deps.mutationQueue.enqueue("config", async () => {
    deps.assertOpen();
    return run();
  });
}

async function importEngineConfig(
  deps: ImportConfigDeps,
  input: ConfigBundle,
): Promise<ConfigBundle> {
  const bundle = parseConfigBackup(input);

  return enqueueConfigMutation(deps, async () => {
    const store = deps.store;
    const nextSettings = normalizeEngineSettings(
      restoreEngineSettings(bundle.settings, readEngineSettings(store)),
    );
    const restoredMcpServers = restoreMcpServerMap(bundle.mcpServers, getMcpServersRecord(store));
    const parsedMcp = parseMcpConfig({ mcpServers: restoredMcpServers });
    if (parsedMcp.errors.length > 0) {
      throw new EngineError(400, "invalid_mcp_config", parsedMcp.errors.join("; "));
    }
    const nextGlobalMcp = normalizeMcpServerMap(parsedMcp.servers);

    const modelsConfig = bundle.modelsConfig;
    if (modelsConfig !== undefined) {
      await deps.modelRuntime
        .replaceConfig((current) => restoreModelsConfig(modelsConfig, current))
        .catch((error: unknown) => {
          if (error instanceof ModelsConfigError)
            throw new EngineError(400, "invalid_models_config", error.message);
          throw error;
        });
    }

    store.transaction(() => {
      store.setKv(KV_SETTINGS, nextSettings);
      store.setKv(KV_MODEL_PROFILES, bundle.modelProfiles);
      if (bundle.skillsPolicy === undefined) store.deleteKv(KV_SKILLS_POLICY);
      else store.setKv(KV_SKILLS_POLICY, bundle.skillsPolicy);
      store.setKv(KV_MCP_SERVERS, nextGlobalMcp);
      pruneOrphanProjectMcpOverrides(store, nextGlobalMcp);
    });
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
      enqueueConfigMutation(deps, () => patchEngineSettings(deps.store, patch, deps.configApplied)),
    ),
    put: guardAsync(deps.assertOpen, (next) =>
      enqueueConfigMutation(deps, () => putEngineSettings(deps.store, next, deps.configApplied)),
    ),
    getModelProfiles: guardSync(deps.assertOpen, deps.knobs.modelProfiles),
    putModelProfiles: guardAsync(deps.assertOpen, (doc) =>
      enqueueConfigMutation(deps, () => putModelProfiles(deps.store, doc, deps.configApplied)),
    ),
    exportConfig: guardAsync(deps.assertOpen, (opts) =>
      enqueueConfigMutation(deps, () => exportEngineConfig(deps, opts)),
    ),
    importConfig: guardAsync(deps.assertOpen, (input) => importEngineConfig(deps, input)),
  };
}
