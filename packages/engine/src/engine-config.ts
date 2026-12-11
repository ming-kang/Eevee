import { readFile, rm } from "node:fs/promises";
import { clampThinkingLevel, type Models } from "@earendil-works/pi-ai";
import { isEnoent, withFileLock, writeFileAtomic } from "@eevee/agent";
import {
  composeProviders,
  type ModelRuntime,
  ModelsConfigError,
  parseModelsConfig,
  writeModelsJsonFile,
} from "@eevee/agent/models";
import { type ModelSlots, type ProjectLimits, resolveProjectLimits } from "@eevee/core";
import { normalizeMcpServerMap, parseMcpConfig } from "@eevee/mcp";
import {
  type ConfigBundle,
  ConfigBundleSchema,
  DEFAULT_MODEL_PROFILE_PRESETS,
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  deepEqualJson,
  type EngineSettings,
  type EngineSettingsPatch,
  EngineSettingsPatchSchema,
  EngineSettingsSchema,
  type ModelProfilesDocument,
  ModelProfilesDocumentSchema,
  type ModelsConfig,
  type ModelsConfigInput,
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
import { type EngineStore, mergeModelSlots, mergeToolsSettings } from "./store.ts";

export { mergeModelSlots, mergeToolsSettings } from "./store.ts";
export {
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  DEFAULT_WORKER_CONTEXT_TOKENS,
};

export const KV_SETTINGS = "settings";
export const KV_MODEL_PROFILES = "model_profiles";
export const KV_SKILLS_POLICY = "skills_policy";

export type EngineDefaults = {
  readonly defaultModelSlots?: ModelSlots;
  readonly maxActiveWorkers?: number;
  readonly backgroundAfterMs?: number;
  readonly routerContextTokens?: number;
  readonly routerMemoryViewRatio?: number;
  readonly workerContextTokens?: number;
  readonly workerKeepRecentRatio?: number;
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

export function mergeEngineSettings(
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
  const routerMemoryViewRatio =
    validated.routerMemoryViewRatio === null
      ? undefined
      : (validated.routerMemoryViewRatio ?? current.routerMemoryViewRatio);
  const workerKeepRecentRatio =
    validated.workerKeepRecentRatio === null
      ? undefined
      : (validated.workerKeepRecentRatio ?? current.workerKeepRecentRatio);
  return {
    ...(maxActiveWorkers === undefined ? {} : { maxActiveWorkers }),
    ...(validated.backgroundAfterMs !== undefined
      ? { backgroundAfterMs: validated.backgroundAfterMs }
      : current.backgroundAfterMs !== undefined
        ? { backgroundAfterMs: current.backgroundAfterMs }
        : {}),
    ...(routerContextTokens === undefined ? {} : { routerContextTokens }),
    ...(routerMemoryViewRatio === undefined ? {} : { routerMemoryViewRatio }),
    ...(workerContextTokens === undefined ? {} : { workerContextTokens }),
    ...(workerKeepRecentRatio === undefined ? {} : { workerKeepRecentRatio }),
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

export function putModelProfiles(
  store: EngineStore,
  doc: ModelProfilesDocument,
): ModelProfilesDocument {
  const validated = parseWithSchema(ModelProfilesDocumentSchema, doc, "ModelProfilesDocument");
  store.setKv(KV_MODEL_PROFILES, validated);
  return validated;
}

export async function patchEngineSettings(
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

export async function putEngineSettings(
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

export type EngineKnobsSnapshot = {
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

export type ExportConfigOptions = {
  readonly includeSecrets?: boolean;
};

export type ExportConfigDeps = {
  readonly layout: DataDirLayout;
  readonly store: EngineStore;
};

export async function exportEngineConfig(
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

async function readOptionalFileText(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

export type ImportConfigDeps = ExportConfigDeps & {
  readonly modelRuntime: ModelRuntime;
  readonly mutationQueue: KeyedSerialQueue;
  readonly assertOpen: () => void;
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
  readonly configApplied: () => Promise<void>;
};

export async function importEngineConfig(
  deps: ImportConfigDeps,
  input: ConfigBundle,
): Promise<ConfigBundle> {
  const bundle = parseWithSchema(ConfigBundleSchema, input, "ConfigBundle");

  return deps.mutationQueue.enqueue("global", async () => {
    deps.assertOpen();

    const nextSettings = normalizeEngineSettings(
      restoreEngineSettings(bundle.settings, readEngineSettings(deps.store)),
    );
    const previousGlobalMcp = getMcpServersRecord(deps.store);
    const restoredMcpServers = restoreMcpServerMap(bundle.mcpServers, previousGlobalMcp);
    const parsedMcp = parseMcpConfig({ mcpServers: restoredMcpServers });
    if (parsedMcp.errors.length > 0) {
      throw new EngineError(400, "invalid_mcp_config", parsedMcp.errors.join("; "));
    }

    let previousModelsRaw: string | undefined;
    let restoredModelsConfig: ModelsConfig | undefined;
    if (bundle.modelsConfig !== undefined) {
      previousModelsRaw = await withFileLock(deps.layout.modelsFile, () =>
        readOptionalFileText(deps.layout.modelsFile),
      );
      let existingModelsConfig: ModelsConfig | undefined;
      if (previousModelsRaw !== undefined) {
        try {
          existingModelsConfig = parseModelsConfig(previousModelsRaw);
        } catch {
          existingModelsConfig = undefined;
        }
      }
      restoredModelsConfig = restoreModelsConfig(bundle.modelsConfig, existingModelsConfig);
      try {
        composeProviders(restoredModelsConfig, { env: deps.env });
      } catch (error) {
        if (error instanceof ModelsConfigError || error instanceof Error) {
          throw new EngineError(400, "invalid_models_config", error.message);
        }
        throw error;
      }
    }

    let modelsWritten = false;
    const rollbackModels = async (): Promise<void> => {
      if (!modelsWritten) return;
      await withFileLock(deps.layout.modelsFile, async () => {
        if (previousModelsRaw !== undefined) {
          await writeFileAtomic(deps.layout.modelsFile, previousModelsRaw, 0o600);
        } else {
          await rm(deps.layout.modelsFile, { force: true });
        }
      });
      await deps.modelRuntime.reload();
    };

    try {
      if (restoredModelsConfig !== undefined) {
        await writeModelsJsonFile(deps.layout.modelsFile, restoredModelsConfig);
        modelsWritten = true;
        await deps.modelRuntime.reload();
      }
    } catch (error) {
      await rollbackModels().catch(() => undefined);
      throw error;
    }

    const nextGlobalMcp = normalizeMcpServerMap(parsedMcp.servers);
    let kvSnapshots: readonly {
      readonly key: string;
      readonly present: boolean;
      readonly value: unknown;
    }[];
    let previousProjects: ReturnType<EngineStore["listProjectMcpEntries"]>;

    try {
      ({ kvSnapshots, previousProjects } = deps.store.transaction(() => {
        const snapshots = [
          {
            key: KV_SETTINGS,
            present: deps.store.hasKv(KV_SETTINGS),
            value: deps.store.getKvParsed(KV_SETTINGS, EngineSettingsSchema),
          },
          {
            key: KV_MODEL_PROFILES,
            present: deps.store.hasKv(KV_MODEL_PROFILES),
            value: deps.store.getKvParsed(KV_MODEL_PROFILES, ModelProfilesDocumentSchema),
          },
          {
            key: KV_SKILLS_POLICY,
            present: deps.store.hasKv(KV_SKILLS_POLICY),
            value: deps.store.getKvParsed(KV_SKILLS_POLICY, SkillPolicyMapSchema),
          },
          {
            key: KV_MCP_SERVERS,
            present: deps.store.hasKv(KV_MCP_SERVERS),
            value: deps.store.getKvParsed(KV_MCP_SERVERS, McpServersMapSchema),
          },
        ];
        const prevProjects = deps.store.listProjectMcpEntries();

        deps.store.setKv(KV_SETTINGS, nextSettings);
        deps.store.setKv(KV_MODEL_PROFILES, bundle.modelProfiles);
        if (bundle.skillsPolicy !== undefined) {
          deps.store.setKv(KV_SKILLS_POLICY, bundle.skillsPolicy);
        } else {
          deps.store.deleteKv(KV_SKILLS_POLICY);
        }
        deps.store.setKv(KV_MCP_SERVERS, nextGlobalMcp);
        pruneOrphanProjectMcpOverrides(deps.store, nextGlobalMcp);

        return { kvSnapshots: snapshots, previousProjects: prevProjects };
      }));
    } catch (error) {
      await rollbackModels().catch(() => undefined);
      throw error;
    }

    try {
      await deps.configApplied();
    } catch (error) {
      deps.store.transaction(() => {
        for (const entry of kvSnapshots) {
          if (!entry.present || entry.value === undefined) {
            deps.store.deleteKv(entry.key);
          } else {
            deps.store.setKv(entry.key, entry.value);
          }
        }
        for (const project of previousProjects) {
          const current = deps.store.getProjectMcpServers(project.id);
          if (!deepEqualJson(current, project.servers)) {
            deps.store.setProjectMcpServers(project.id, project.servers ?? null);
          }
        }
      });
      await rollbackModels().catch(() => undefined);
      await deps.configApplied().catch(() => undefined);
      throw error;
    }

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
      deps.mutationQueue.enqueue("global", async () => {
        deps.assertOpen();
        return patchEngineSettings(deps.store, patch, deps.configApplied);
      }),
    ),
    put: guardAsync(deps.assertOpen, (next) =>
      deps.mutationQueue.enqueue("global", async () => {
        deps.assertOpen();
        return putEngineSettings(deps.store, next, deps.configApplied);
      }),
    ),
    getModelProfiles: guardSync(deps.assertOpen, deps.knobs.modelProfiles),
    putModelProfiles: guardAsync(deps.assertOpen, (doc) =>
      deps.mutationQueue.enqueue("global", async () => {
        deps.assertOpen();
        return putModelProfiles(deps.store, doc);
      }),
    ),
    exportConfig: guardAsync(deps.assertOpen, (opts) => exportEngineConfig(deps, opts)),
    importConfig: guardAsync(deps.assertOpen, (input) => importEngineConfig(deps, input)),
  };
}
