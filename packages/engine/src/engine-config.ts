import { readFile, rm } from "node:fs/promises";
import { isMcpServerOverride } from "@earendil-works/pi-mcp";
import { map, type Schema } from "@earendil-works/pi-schema";
import {
  isRecord,
  type McpHub,
  type McpOAuthCredentialStore,
  type McpServerEntry,
  mcpOAuthStoreKey,
  normalizeMcpServerMap,
  parseMcpConfig,
  resolveEffectiveMcpServers,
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
  type EngineSettings,
  type EngineSettingsPatch,
  EngineSettingsPatchSchema,
  EngineSettingsSchema,
  type McpServerConfigPayload,
  McpServerConfigSchema,
  type McpServerEntryInput,
  McpServerEntryInputSchema,
  type ModelProfilesDocument,
  ModelProfilesDocumentSchema,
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
} from "./config-redaction.ts";
import type { DataDirLayout } from "./data-dir.ts";
import { EngineError, guardAsync, guardSync } from "./engine-error.ts";
import { GLOBAL_MCP_OAUTH_SCOPE, projectMcpOAuthScope } from "./mcp-oauth-sessions.ts";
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
export const KV_MCP_SERVERS = "mcp_servers";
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

const McpServersMapSchema = map(McpServerConfigSchema);
const McpServerEntryMapSchema = map(McpServerEntryInputSchema);

export function resolveEffectiveProjectMcp(
  globalServers: Readonly<Record<string, unknown>>,
  projectServers: Readonly<Record<string, unknown>>,
  strict = false,
): {
  readonly entries: McpServerEntry[];
  readonly effectiveServers: Record<string, McpServerConfigPayload>;
  readonly normalizedProjectServers: Record<string, McpServerEntryInput>;
} {
  const resolved = resolveEffectiveMcpServers(globalServers, projectServers);
  if (strict && resolved.errors.length > 0) {
    throw new EngineError(400, "invalid_mcp_config", resolved.errors.join("; "));
  }
  return {
    entries: resolved.entries,
    effectiveServers: parseWithSchema(
      McpServersMapSchema,
      resolved.effectiveServers,
      "effective MCP servers",
    ),
    normalizedProjectServers: parseWithSchema(
      McpServerEntryMapSchema,
      resolved.normalizedProjectServers,
      "normalized project MCP servers",
    ),
  };
}

export function resolveEffectiveProjectMcpForStore(
  store: EngineStore,
  projectId: string,
): McpServerEntry[] {
  const globalServers = getMcpServersRecord(store);
  const projectServers = store.getProjectMcpServers(projectId) ?? {};
  return resolveEffectiveProjectMcp(globalServers, projectServers, false).entries;
}

export function hasProjectMcpOverrides(store: EngineStore, projectId: string): boolean {
  const projectServers = store.getProjectMcpServers(projectId);
  return projectServers !== undefined && Object.keys(projectServers).length > 0;
}

export function hasDedicatedProjectMcpHub(store: EngineStore, projectId: string): boolean {
  if (hasProjectMcpOverrides(store, projectId)) return true;
  const projectEnv = store.getProject(projectId)?.env;
  return projectEnv !== undefined && Object.keys(projectEnv).length > 0;
}

export function readEngineSettings(store: EngineStore): EngineSettings {
  return store.getKvParsed(KV_SETTINGS, EngineSettingsSchema) ?? {};
}

export function effectiveEngineSettings(store: EngineStore): EngineSettings {
  return readEngineSettings(store);
}

export function readModelProfiles(store: EngineStore): ModelProfilesDocument {
  return store.getKvParsed(KV_MODEL_PROFILES, ModelProfilesDocumentSchema) ?? { profiles: [] };
}

export function getMcpServersRecord(store: EngineStore): Record<string, McpServerConfigPayload> {
  return store.getKvParsed(KV_MCP_SERVERS, McpServersMapSchema) ?? {};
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
      mergeToolsSettings(effectiveEngineSettings(store).tools, store.getProject(projectId)?.tools),
    modelSlots: () => {
      const settingsModels = effectiveEngineSettings(store).models;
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
      effectiveEngineSettings(store).maxActiveWorkers ??
      defaults.maxActiveWorkers ??
      DEFAULT_MAX_ACTIVE_WORKERS,
    backgroundAfterMs: () =>
      effectiveEngineSettings(store).backgroundAfterMs ??
      defaults.backgroundAfterMs ??
      DEFAULT_BACKGROUND_AFTER_MS,
    routerContextTokens: () =>
      effectiveEngineSettings(store).routerContextTokens ??
      defaults.routerContextTokens ??
      DEFAULT_ROUTER_CONTEXT_TOKENS,
    routerMemoryViewRatio: () =>
      effectiveEngineSettings(store).routerMemoryViewRatio ??
      defaults.routerMemoryViewRatio ??
      DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
    workerContextTokens: () =>
      effectiveEngineSettings(store).workerContextTokens ??
      defaults.workerContextTokens ??
      DEFAULT_WORKER_CONTEXT_TOKENS,
    workerKeepRecentRatio: () =>
      effectiveEngineSettings(store).workerKeepRecentRatio ??
      defaults.workerKeepRecentRatio ??
      DEFAULT_WORKER_KEEP_RECENT_RATIO,
    idleHibernateMs: () =>
      effectiveEngineSettings(store).idleHibernateMs ??
      defaults.idleHibernateMs ??
      DEFAULT_IDLE_HIBERNATE_MS,
  };
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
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
  let modelsConfig: Record<string, unknown> | undefined;
  try {
    const text = await readFile(deps.layout.modelsFile, "utf8");
    const parsed = parseModelsConfig(text) as unknown as Record<string, unknown>;
    modelsConfig = includeSecrets ? parsed : redactModelsConfig(parsed);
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

export type RemovedHttpMcpServer = {
  readonly name: string;
  readonly url: string;
};

export function httpUrlOfMcpRecord(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.url !== "string" || !URL.canParse(raw.url)) return undefined;
  if (raw.type !== undefined && raw.type !== "http" && raw.type !== "streamable-http") {
    return undefined;
  }
  return raw.url;
}

export function findRemovedHttpMcpServers(
  previous: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
): RemovedHttpMcpServer[] {
  const removed: RemovedHttpMcpServer[] = [];
  for (const [name, prevRaw] of Object.entries(previous)) {
    const prevUrl = httpUrlOfMcpRecord(prevRaw);
    if (prevUrl === undefined) continue;
    const nextRaw = Object.hasOwn(next, name) ? next[name] : undefined;
    const nextUrl = httpUrlOfMcpRecord(nextRaw);
    if (
      nextUrl === undefined ||
      mcpOAuthStoreKey(name, prevUrl) !== mcpOAuthStoreKey(name, nextUrl)
    ) {
      removed.push({ name, url: prevUrl });
    }
  }
  return removed;
}

function collectReferencedOAuthKeys(store: EngineStore): Set<string> {
  const keys = new Set<string>();
  const addFromMap = (servers: Readonly<Record<string, unknown>>) => {
    for (const [name, raw] of Object.entries(servers)) {
      const url = httpUrlOfMcpRecord(raw);
      if (url !== undefined) {
        keys.add(mcpOAuthStoreKey(name, url));
      }
    }
  };
  addFromMap(getMcpServersRecord(store));
  for (const project of store.listProjectMcpEntries()) {
    if (project.servers !== undefined) {
      addFromMap(project.servers);
    }
  }
  return keys;
}

export function pruneOrphanProjectMcpOverrides(
  store: EngineStore,
  nextGlobalServers: Readonly<Record<string, unknown>>,
): void {
  for (const project of store.listProjectMcpEntries()) {
    if (project.servers === undefined) continue;
    let changed = false;
    const nextProjectServers: Record<string, McpServerEntryInput> = {};
    for (const [name, raw] of Object.entries(project.servers)) {
      if (isRecord(raw) && isMcpServerOverride(raw) && !Object.hasOwn(nextGlobalServers, name)) {
        changed = true;
        continue;
      }
      nextProjectServers[name] = raw;
    }
    if (changed) {
      store.setProjectMcpServers(
        project.id,
        Object.keys(nextProjectServers).length === 0 ? null : nextProjectServers,
      );
    }
  }
}

export type OAuthCancellationScope = {
  readonly scopeKey: string;
  readonly serverNames: readonly string[];
};

export function collectGlobalMcpOAuthCancellations(
  store: EngineStore,
  removedGlobalHttp: readonly RemovedHttpMcpServer[],
): OAuthCancellationScope[] {
  if (removedGlobalHttp.length === 0) return [];
  const scopes: OAuthCancellationScope[] = [
    {
      scopeKey: GLOBAL_MCP_OAUTH_SCOPE,
      serverNames: removedGlobalHttp.map((entry) => entry.name),
    },
  ];
  for (const project of store.listProjectMcpEntries()) {
    const projectServers = project.servers ?? {};
    const inheritedNames = removedGlobalHttp
      .filter((entry) => {
        const raw = projectServers[entry.name];
        return raw === undefined || (isRecord(raw) && isMcpServerOverride(raw));
      })
      .map((entry) => entry.name);
    if (inheritedNames.length > 0) {
      scopes.push({
        scopeKey: projectMcpOAuthScope(project.id),
        serverNames: inheritedNames,
      });
    }
  }
  return scopes;
}

export type CleanupRemovedMcpOAuthOptions = {
  readonly store: EngineStore;
  readonly oauthStore: McpOAuthCredentialStore;
  readonly cancelOAuthForServers: (
    serverNames: readonly string[],
    scopeKey?: string,
  ) => Promise<void>;
  readonly removed: readonly RemovedHttpMcpServer[];
  readonly cancelServerNames?: readonly string[];
  readonly cancellations?: readonly OAuthCancellationScope[];
};

export async function cleanupRemovedMcpOAuth(
  options: CleanupRemovedMcpOAuthOptions,
): Promise<void> {
  if (options.cancellations !== undefined) {
    for (const scope of options.cancellations) {
      if (scope.serverNames.length > 0) {
        await options.cancelOAuthForServers(scope.serverNames, scope.scopeKey);
      }
    }
  } else {
    const cancelNames = options.cancelServerNames ?? options.removed.map((entry) => entry.name);
    if (cancelNames.length > 0) {
      await options.cancelOAuthForServers(cancelNames);
    }
  }
  if (options.removed.length === 0) return;

  const referencedKeys = collectReferencedOAuthKeys(options.store);
  const removedKeys = new Set<string>();
  for (const entry of options.removed) {
    const key = mcpOAuthStoreKey(entry.name, entry.url);
    if (removedKeys.has(key) || referencedKeys.has(key)) continue;
    removedKeys.add(key);
    await options.oauthStore.remove(entry.name, entry.url);
  }
}

export type GlobalMcpReplacementDeps = {
  readonly store: EngineStore;
  readonly mcpHub: McpHub;
  readonly oauthStore: McpOAuthCredentialStore;
  readonly cancelOAuthForServers: (
    serverNames: readonly string[],
    scopeKey?: string,
  ) => Promise<void>;
  readonly syncProjects: () => Promise<void>;
};

export type ApplyGlobalMcpReplacementOptions = {
  readonly servers: readonly McpServerEntry[];
  readonly extraKvEntries?: readonly { readonly key: string; readonly schema: Schema }[];
  readonly mutateExtraStore?: () => void;
  readonly beforeReload?: () => Promise<void>;
  readonly onRollback?: () => Promise<void>;
};

export async function applyGlobalMcpReplacement(
  deps: GlobalMcpReplacementDeps,
  options: ApplyGlobalMcpReplacementOptions,
): Promise<void> {
  const nextGlobal = normalizeMcpServerMap(options.servers);
  const kvTargets: readonly { readonly key: string; readonly schema: Schema }[] = [
    { key: KV_MCP_SERVERS, schema: McpServersMapSchema },
    ...(options.extraKvEntries ?? []),
  ];
  const { kvSnapshots, previousProjects, removedHttp, cancellations } = deps.store.transaction(
    () => {
      const snapshots = kvTargets.map(({ key, schema }) => ({
        key,
        present: deps.store.hasKv(key),
        value: deps.store.getKvParsed(key, schema),
      }));
      const prevGlobal = getMcpServersRecord(deps.store);
      const prevProjects = deps.store.listProjectMcpEntries();
      const removed = findRemovedHttpMcpServers(prevGlobal, nextGlobal);
      const scopes = collectGlobalMcpOAuthCancellations(deps.store, removed);
      options.mutateExtraStore?.();
      deps.store.setKv(KV_MCP_SERVERS, nextGlobal);
      pruneOrphanProjectMcpOverrides(deps.store, nextGlobal);
      return {
        kvSnapshots: snapshots,
        previousProjects: prevProjects,
        removedHttp: removed,
        cancellations: scopes,
      };
    },
  );

  try {
    await options.beforeReload?.();
    await deps.mcpHub.reload(options.servers);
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
        if (JSON.stringify(current) !== JSON.stringify(project.servers)) {
          deps.store.setProjectMcpServers(project.id, project.servers ?? null);
        }
      }
    });
    await options.onRollback?.().catch(() => undefined);
    throw error;
  }

  await cleanupRemovedMcpOAuth({
    store: deps.store,
    oauthStore: deps.oauthStore,
    cancelOAuthForServers: deps.cancelOAuthForServers,
    removed: removedHttp,
    cancellations,
  });
  await deps.syncProjects();
}

async function readOptionalFileText(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

export type ImportConfigDeps = ExportConfigDeps &
  GlobalMcpReplacementDeps & {
    readonly modelRuntime: ModelRuntime;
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

  return deps.mutationQueue.enqueue("global", async () => {
    deps.assertOpen();
    const restoredMcpServers = restoreMcpServerMap(
      bundle.mcpServers,
      getMcpServersRecord(deps.store),
    );
    const parsedMcp = parseMcpConfig({ mcpServers: restoredMcpServers });
    if (parsedMcp.errors.length > 0) {
      throw new EngineError(400, "invalid_mcp_config", parsedMcp.errors.join("; "));
    }

    let previousModelsRaw: string | undefined;
    let parsedModelsConfig: ReturnType<typeof parseModelsConfig> | undefined;
    if (bundle.modelsConfig !== undefined) {
      previousModelsRaw = await withFileLock(deps.layout.modelsFile, () =>
        readOptionalFileText(deps.layout.modelsFile),
      );
      let existingModelsConfig: Record<string, unknown> | undefined;
      if (previousModelsRaw !== undefined) {
        try {
          existingModelsConfig = parseModelsConfig(previousModelsRaw) as unknown as Record<
            string,
            unknown
          >;
        } catch {
          existingModelsConfig = undefined;
        }
      }
      const restoredModelsConfig = restoreModelsConfig(bundle.modelsConfig, existingModelsConfig);
      try {
        parsedModelsConfig = parseModelsConfig(JSON.stringify(restoredModelsConfig));
        composeProviders(parsedModelsConfig, { env: deps.env });
      } catch (error) {
        if (error instanceof ModelsConfigError || error instanceof Error) {
          throw new EngineError(400, "invalid_models_config", error.message);
        }
        throw error;
      }
    }

    let modelsWritten = false;

    await applyGlobalMcpReplacement(deps, {
      servers: parsedMcp.servers,
      extraKvEntries: [
        { key: KV_SETTINGS, schema: EngineSettingsSchema },
        { key: KV_MODEL_PROFILES, schema: ModelProfilesDocumentSchema },
        { key: KV_SKILLS_POLICY, schema: SkillPolicyMapSchema },
      ],
      mutateExtraStore: () => {
        deps.store.setKv(KV_SETTINGS, bundle.settings);
        deps.store.setKv(KV_MODEL_PROFILES, bundle.modelProfiles);
        if (bundle.skillsPolicy !== undefined) {
          deps.store.setKv(KV_SKILLS_POLICY, bundle.skillsPolicy);
        } else {
          deps.store.deleteKv(KV_SKILLS_POLICY);
        }
      },
      beforeReload: async () => {
        if (parsedModelsConfig === undefined) return;
        await writeModelsJsonFile(deps.layout.modelsFile, parsedModelsConfig);
        modelsWritten = true;
        await deps.modelRuntime.reload();
      },
      onRollback: async () => {
        if (!modelsWritten) return;
        await withFileLock(deps.layout.modelsFile, async () => {
          if (previousModelsRaw !== undefined) {
            await writeFileAtomic(deps.layout.modelsFile, previousModelsRaw, 0o600);
          } else {
            await rm(deps.layout.modelsFile, { force: true });
          }
        });
        await deps.modelRuntime.reload();
      },
    });

    await deps.applySettings();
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
