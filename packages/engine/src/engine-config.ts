import { readFile, rm } from "node:fs/promises";
import {
  isEnoent,
  normalizeMcpServerMap,
  parseMcpConfig,
  withFileLock,
  writeFileAtomic,
} from "@eevee/agent";
import {
  composeProviders,
  type ModelRuntime,
  ModelsConfigError,
  parseModelsConfig,
  writeModelsJsonFile,
} from "@eevee/agent/models";
import type { ModelSlots } from "@eevee/core";
import {
  type ConfigBundle,
  ConfigBundleSchema,
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  DEFAULT_WORKER_KEEP_RECENT_RATIO,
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
  redactMcpServerMap,
  redactModelsConfig,
  restoreMcpServerMap,
  restoreModelsConfig,
  toModelsConfigInput,
} from "./config-redaction.ts";
import type { DataDirLayout } from "./data-dir.ts";
import { EngineError, guardAsync, guardSync } from "./engine-error.ts";
import {
  collectGlobalMcpOAuthCancellations,
  findRemovedHttpMcpServers,
  getMcpServersRecord,
  KV_MCP_SERVERS,
  type McpCoordinator,
  McpServersMapSchema,
  pruneOrphanProjectMcpOverrides,
} from "./mcp-coordinator.ts";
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

export const DEFAULT_MAX_ACTIVE_WORKERS = 3;
export const DEFAULT_BACKGROUND_AFTER_MS = 30_000;
export const DEFAULT_IDLE_HIBERNATE_MS = 10 * 60_000;
export const MAX_HIBERNATE_SWEEP_MS = 30_000;
export const MIN_HIBERNATE_SWEEP_MS = 25;

export type EngineDefaults = {
  readonly defaultModelSlots?: ModelSlots;
  readonly maxActiveWorkers?: number;
  readonly backgroundAfterMs?: number;
  readonly routerContextTokens?: number;
  readonly routerMemoryViewRatio?: number;
  readonly workerContextTokens?: number;
  readonly workerKeepRecentRatio?: number;
  readonly idleHibernateMs?: number;
};

export function formatModelProfiles(doc: ModelProfilesDocument): string | undefined {
  const notes = doc.notes?.trim();
  if (doc.profiles.length === 0 && !notes) return undefined;
  const lines: string[] = [];
  if (doc.profiles.length > 0) {
    lines.push(
      "Configured Worker model profiles (pass `profile` name to `ticket` `start` or `send`):",
    );
    for (const profile of doc.profiles) {
      lines.push(`- ${profile.id}: ${profile.description}`);
    }
  }
  if (notes) {
    if (lines.length > 0) lines.push("");
    lines.push(notes);
  }
  return lines.join("\n");
}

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
  return {
    ...(validated.maxActiveWorkers !== undefined
      ? { maxActiveWorkers: validated.maxActiveWorkers }
      : current.maxActiveWorkers !== undefined
        ? { maxActiveWorkers: current.maxActiveWorkers }
        : {}),
    ...(validated.backgroundAfterMs !== undefined
      ? { backgroundAfterMs: validated.backgroundAfterMs }
      : current.backgroundAfterMs !== undefined
        ? { backgroundAfterMs: current.backgroundAfterMs }
        : {}),
    ...(validated.routerContextTokens !== undefined
      ? { routerContextTokens: validated.routerContextTokens }
      : current.routerContextTokens !== undefined
        ? { routerContextTokens: current.routerContextTokens }
        : {}),
    ...(validated.routerMemoryViewRatio !== undefined
      ? { routerMemoryViewRatio: validated.routerMemoryViewRatio }
      : current.routerMemoryViewRatio !== undefined
        ? { routerMemoryViewRatio: current.routerMemoryViewRatio }
        : {}),
    ...(validated.workerContextTokens !== undefined
      ? { workerContextTokens: validated.workerContextTokens }
      : current.workerContextTokens !== undefined
        ? { workerContextTokens: current.workerContextTokens }
        : {}),
    ...(validated.workerKeepRecentRatio !== undefined
      ? { workerKeepRecentRatio: validated.workerKeepRecentRatio }
      : current.workerKeepRecentRatio !== undefined
        ? { workerKeepRecentRatio: current.workerKeepRecentRatio }
        : {}),
    ...(validated.idleHibernateMs !== undefined
      ? { idleHibernateMs: validated.idleHibernateMs }
      : current.idleHibernateMs !== undefined
        ? { idleHibernateMs: current.idleHibernateMs }
        : {}),
    ...(mergedModels !== undefined ? { models: mergedModels } : {}),
    ...(mergedTools !== undefined ? { tools: mergedTools } : {}),
    ...(nextInstructions !== undefined ? { routerInstructions: nextInstructions } : {}),
  };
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
  applySettings: () => Promise<void>,
): Promise<EngineSettings> {
  const validated = parseWithSchema(EngineSettingsPatchSchema, patch, "EngineSettingsPatch");
  const next = mergeEngineSettings(readEngineSettings(store), validated);
  store.setKv(KV_SETTINGS, next);
  await applySettings();
  return next;
}

export async function putEngineSettings(
  store: EngineStore,
  next: EngineSettings,
  applySettings: () => Promise<void>,
): Promise<EngineSettings> {
  const validated = parseWithSchema(EngineSettingsSchema, next, "EngineSettings");
  store.setKv(KV_SETTINGS, validated);
  await applySettings();
  return validated;
}

export type EngineKnobs = {
  readonly modelSlots: () => ModelSlots;
  readonly maxActiveWorkers: () => number;
  readonly backgroundAfterMs: () => number;
  readonly routerContextTokens: () => number;
  readonly routerMemoryViewRatio: () => number;
  readonly workerContextTokens: () => number;
  readonly workerKeepRecentRatio: () => number;
  readonly idleHibernateMs: () => number;
  readonly toolPolicy: (projectId: string) => ToolsSettings | undefined;
};

export function engineKnobs(store: EngineStore, defaults: EngineDefaults): EngineKnobs {
  return {
    toolPolicy: (projectId) =>
      mergeToolsSettings(readEngineSettings(store).tools, store.getProject(projectId)?.tools),
    modelSlots: () => {
      const settingsModels = readEngineSettings(store).models;
      const slots = defaults.defaultModelSlots;
      const router = settingsModels?.router ?? slots?.router;
      const worker = settingsModels?.worker ?? slots?.worker;
      const dreamer = settingsModels?.dreamer ?? slots?.dreamer;
      return {
        ...(router === undefined ? {} : { router }),
        ...(worker === undefined ? {} : { worker }),
        ...(dreamer === undefined ? {} : { dreamer }),
      };
    },
    maxActiveWorkers: () =>
      readEngineSettings(store).maxActiveWorkers ??
      defaults.maxActiveWorkers ??
      DEFAULT_MAX_ACTIVE_WORKERS,
    backgroundAfterMs: () =>
      readEngineSettings(store).backgroundAfterMs ??
      defaults.backgroundAfterMs ??
      DEFAULT_BACKGROUND_AFTER_MS,
    routerContextTokens: () =>
      readEngineSettings(store).routerContextTokens ??
      defaults.routerContextTokens ??
      DEFAULT_ROUTER_CONTEXT_TOKENS,
    routerMemoryViewRatio: () =>
      readEngineSettings(store).routerMemoryViewRatio ??
      defaults.routerMemoryViewRatio ??
      DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
    workerContextTokens: () =>
      readEngineSettings(store).workerContextTokens ??
      defaults.workerContextTokens ??
      DEFAULT_WORKER_CONTEXT_TOKENS,
    workerKeepRecentRatio: () =>
      readEngineSettings(store).workerKeepRecentRatio ??
      defaults.workerKeepRecentRatio ??
      DEFAULT_WORKER_KEEP_RECENT_RATIO,
    idleHibernateMs: () =>
      readEngineSettings(store).idleHibernateMs ??
      defaults.idleHibernateMs ??
      DEFAULT_IDLE_HIBERNATE_MS,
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
  return {
    version: 1,
    settings: readEngineSettings(deps.store),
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
  readonly mcp: McpCoordinator;
  readonly mutationQueue: KeyedSerialQueue;
  readonly assertOpen: () => void;
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
  readonly applySettings: () => Promise<void>;
};

export async function importEngineConfig(
  deps: ImportConfigDeps,
  input: ConfigBundle,
): Promise<ConfigBundle> {
  const bundle = parseWithSchema(ConfigBundleSchema, input, "ConfigBundle");

  return deps.mutationQueue.enqueue("global", () =>
    deps.mcp.withGlobalExclusive(async () => {
      deps.assertOpen();

      const previousGlobalMcp = getMcpServersRecord(deps.store);
      const previousMcpEntries = parseMcpConfig({ mcpServers: previousGlobalMcp }).servers;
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
      let mcpReloaded = false;

      const rollbackStaged = async (): Promise<void> => {
        if (mcpReloaded) {
          await deps.mcp.reloadGlobalHub(previousMcpEntries).catch(() => undefined);
        }
        if (modelsWritten) {
          await withFileLock(deps.layout.modelsFile, async () => {
            if (previousModelsRaw !== undefined) {
              await writeFileAtomic(deps.layout.modelsFile, previousModelsRaw, 0o600);
            } else {
              await rm(deps.layout.modelsFile, { force: true });
            }
          });
          await deps.modelRuntime.reload();
        }
      };

      try {
        if (restoredModelsConfig !== undefined) {
          await writeModelsJsonFile(deps.layout.modelsFile, restoredModelsConfig);
          modelsWritten = true;
          await deps.modelRuntime.reload();
        }
        await deps.mcp.reloadGlobalHub(parsedMcp.servers);
        mcpReloaded = true;
      } catch (error) {
        await rollbackStaged().catch(() => undefined);
        throw error;
      }

      const nextGlobalMcp = normalizeMcpServerMap(parsedMcp.servers);
      let kvSnapshots: readonly {
        readonly key: string;
        readonly present: boolean;
        readonly value: unknown;
      }[];
      let previousProjects: ReturnType<EngineStore["listProjectMcpEntries"]>;
      let removedHttp: ReturnType<typeof findRemovedHttpMcpServers>;
      let cancellations: ReturnType<typeof collectGlobalMcpOAuthCancellations>;

      try {
        ({ kvSnapshots, previousProjects, removedHttp, cancellations } = deps.store.transaction(
          () => {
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
            const prevGlobal = getMcpServersRecord(deps.store);
            const prevProjects = deps.store.listProjectMcpEntries();
            const removed = findRemovedHttpMcpServers(prevGlobal, nextGlobalMcp);
            const scopes = collectGlobalMcpOAuthCancellations(deps.store, removed);

            deps.store.setKv(KV_SETTINGS, bundle.settings);
            deps.store.setKv(KV_MODEL_PROFILES, bundle.modelProfiles);
            if (bundle.skillsPolicy !== undefined) {
              deps.store.setKv(KV_SKILLS_POLICY, bundle.skillsPolicy);
            } else {
              deps.store.deleteKv(KV_SKILLS_POLICY);
            }
            deps.store.setKv(KV_MCP_SERVERS, nextGlobalMcp);
            pruneOrphanProjectMcpOverrides(deps.store, nextGlobalMcp);

            return {
              kvSnapshots: snapshots,
              previousProjects: prevProjects,
              removedHttp: removed,
              cancellations: scopes,
            };
          },
        ));
      } catch (error) {
        await rollbackStaged().catch(() => undefined);
        throw error;
      }

      try {
        await deps.mcp.syncAllOpenProjectsUnlocked();
        await deps.applySettings();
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
        await rollbackStaged().catch(() => undefined);
        await deps.mcp.syncAllOpenProjectsUnlocked().catch(() => undefined);
        await deps.applySettings().catch(() => undefined);
        throw error;
      }

      await deps.mcp.cleanupRemovedOAuth(removedHttp, cancellations);
      return exportEngineConfig(deps);
    }),
  );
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

export function createSettingsHandle(deps: ImportConfigDeps): SettingsHandle {
  return {
    get: guardSync(deps.assertOpen, () => readEngineSettings(deps.store)),
    patch: guardAsync(deps.assertOpen, (patch) =>
      deps.mutationQueue.enqueue("global", async () => {
        deps.assertOpen();
        return patchEngineSettings(deps.store, patch, deps.applySettings);
      }),
    ),
    put: guardAsync(deps.assertOpen, (next) =>
      deps.mutationQueue.enqueue("global", async () => {
        deps.assertOpen();
        return putEngineSettings(deps.store, next, deps.applySettings);
      }),
    ),
    getModelProfiles: guardSync(deps.assertOpen, () => readModelProfiles(deps.store)),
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
