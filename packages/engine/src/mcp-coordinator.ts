import { join } from "node:path";
import { map } from "@earendil-works/pi-schema";
import {
  createMcpHub,
  isRecord,
  type McpHub,
  type McpHubOptions,
  type McpOAuthCredentialStore,
  type McpServerEntry,
  type McpServerSnapshot,
  mcpOAuthStoreKey,
  normalizeMcpServerMap,
  parseMcpConfig,
  resolveEffectiveMcpServers,
} from "@eevee/agent";
import type { ProjectHandle } from "@eevee/core";
import {
  deepEqualJson,
  isMcpOverrideEntry,
  type McpServerConfigPayload,
  McpServerConfigSchema,
  type McpServerEntryInput,
  McpServerEntryInputSchema,
  type ProjectSummary,
  parseWithSchema,
} from "@eevee/protocol";
import { type DataDirLayout, projectPaths } from "./data-dir.ts";
import { EngineError } from "./engine-error.ts";
import {
  GLOBAL_MCP_OAUTH_SCOPE,
  type McpOAuthSessionManager,
  projectMcpOAuthScope,
} from "./mcp-oauth-sessions.ts";
import { KeyedSerialQueue } from "./serial-queue.ts";
import type { EngineStore } from "./store.ts";

export const KV_MCP_SERVERS = "mcp_servers";

export const McpServersMapSchema = map(McpServerConfigSchema);
const McpServerEntryMapSchema = map(McpServerEntryInputSchema);

export type RemovedHttpMcpServer = {
  readonly name: string;
  readonly url: string;
};

export type OAuthCancellationScope = {
  readonly scopeKey: string;
  readonly serverNames: readonly string[];
};

export type ProjectPoolMcpHost = {
  isDeleting(projectId: string): boolean;
  waitForOpening(projectId: string): Promise<void>;
  openingProjectIds(): Iterable<string>;
  openProject(projectId: string): Promise<ProjectHandle>;
};

export type McpCoordinatorDeps = {
  readonly layout: DataDirLayout;
  readonly store: EngineStore;
  readonly mcpHub: McpHub;
  readonly oauthStore: McpOAuthCredentialStore;
  readonly oauthSessions: McpOAuthSessionManager;
  readonly globalLogPath: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly createMcpTransport?: McpHubOptions["createTransport"];
  readonly isClosed: () => boolean;
  readonly assertOpen: () => void;
  readonly requireProject: (projectId: string) => ProjectSummary;
};

export function getMcpServersRecord(store: EngineStore): Record<string, McpServerConfigPayload> {
  return store.getKvParsed(KV_MCP_SERVERS, McpServersMapSchema) ?? {};
}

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
      if (isMcpOverrideEntry(raw) && !Object.hasOwn(nextGlobalServers, name)) {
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
        return raw === undefined || isMcpOverrideEntry(raw);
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

type OpenProjectMcpEntry = {
  readonly handle: ProjectHandle;
  hub?: McpHub;
  closing: boolean;
};

class McpHierarchyLock {
  readonly #projectQueue = new KeyedSerialQueue();
  #globalChain: Promise<void> = Promise.resolve();
  #barrier: Promise<void> | undefined;
  #activeProjectTasks = 0;
  #idleResolvers: (() => void)[] = [];

  runProject<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    return this.#projectQueue.enqueue(projectId, async () => {
      while (this.#barrier !== undefined) {
        await this.#barrier;
      }
      this.#activeProjectTasks += 1;
      try {
        return await fn();
      } finally {
        this.#activeProjectTasks -= 1;
        if (this.#activeProjectTasks === 0 && this.#idleResolvers.length > 0) {
          const resolvers = this.#idleResolvers.splice(0);
          for (const resolve of resolvers) resolve();
        }
      }
    });
  }

  runGlobalExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#globalChain.then(async () => {
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
      this.#barrier = barrier;
      try {
        while (this.#activeProjectTasks > 0) {
          await new Promise<void>((resolve) => {
            this.#idleResolvers.push(resolve);
          });
        }
        return await fn();
      } finally {
        if (this.#barrier === barrier) {
          this.#barrier = undefined;
        }
        releaseBarrier();
      }
    });
    this.#globalChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  drainProject(projectId: string): Promise<void> {
    return this.#projectQueue.drain(projectId);
  }

  async drainAll(): Promise<void> {
    await this.#globalChain;
    await this.#projectQueue.drainAll();
    await this.#globalChain;
  }
}

export class McpCoordinator {
  readonly layout: DataDirLayout;
  readonly store: EngineStore;
  readonly hub: McpHub;
  readonly oauthStore: McpOAuthCredentialStore;
  readonly oauthSessions: McpOAuthSessionManager;
  readonly globalLogPath: string;
  readonly env: Readonly<Record<string, string | undefined>> | undefined;

  readonly #deps: McpCoordinatorDeps;
  readonly #lock = new McpHierarchyLock();
  readonly #openProjects = new Map<string, OpenProjectMcpEntry>();
  #pool: ProjectPoolMcpHost | undefined;

  constructor(deps: McpCoordinatorDeps) {
    this.#deps = deps;
    this.layout = deps.layout;
    this.store = deps.store;
    this.hub = deps.mcpHub;
    this.oauthStore = deps.oauthStore;
    this.oauthSessions = deps.oauthSessions;
    this.globalLogPath = deps.globalLogPath;
    this.env = deps.env;
  }

  attachPool(pool: ProjectPoolMcpHost): void {
    this.#pool = pool;
  }

  isClosed(): boolean {
    return this.#deps.isClosed();
  }

  assertOpen(): void {
    this.#deps.assertOpen();
  }

  requireProject(projectId: string): ProjectSummary {
    return this.#deps.requireProject(projectId);
  }

  isDeletingProject(projectId: string): boolean {
    return this.#pool?.isDeleting(projectId) ?? false;
  }

  getGlobalServers(): Record<string, McpServerConfigPayload> {
    return getMcpServersRecord(this.store);
  }

  logPathFor(projectId?: string): string {
    if (projectId !== undefined && hasDedicatedProjectMcpHub(this.store, projectId)) {
      return join(projectPaths(this.layout, projectId).logsDir, "mcp.log");
    }
    return this.globalLogPath;
  }

  getProjectHub(projectId: string): McpHub | undefined {
    const openEntry = this.#openProjects.get(projectId);
    if (openEntry !== undefined) {
      return openEntry.hub ?? this.hub;
    }
    if (!hasDedicatedProjectMcpHub(this.store, projectId)) {
      return this.hub;
    }
    return undefined;
  }

  async openProjectHub(projectId: string): Promise<McpHub> {
    const pool = this.#pool;
    if (pool !== undefined) {
      await pool.openProject(projectId);
    }
    return this.getProjectHub(projectId) ?? this.hub;
  }

  prepareProjectHub(project: ProjectSummary): {
    readonly hub: McpHub;
    readonly dedicatedHub?: McpHub;
    readonly cleanup: () => Promise<void>;
  } {
    if (!hasDedicatedProjectMcpHub(this.store, project.id)) {
      return { hub: this.hub, cleanup: async () => {} };
    }
    const servers = resolveEffectiveProjectMcpForStore(this.store, project.id);
    const dedicatedHub = this.#createProjectHub(project, servers);
    dedicatedHub.startBackground();
    return {
      hub: dedicatedHub,
      dedicatedHub,
      cleanup: () => dedicatedHub.close().catch(() => undefined),
    };
  }

  registerOpenProject(projectId: string, handle: ProjectHandle, dedicatedHub?: McpHub): void {
    this.#openProjects.set(projectId, {
      handle,
      ...(dedicatedHub === undefined ? {} : { hub: dedicatedHub }),
      closing: false,
    });
  }

  async drainAndCloseProject(projectId: string, closeHandle: () => Promise<void>): Promise<void> {
    const openEntry = this.#openProjects.get(projectId);
    if (openEntry !== undefined) {
      openEntry.closing = true;
    }
    await this.#lock.drainProject(projectId);
    this.#openProjects.delete(projectId);
    try {
      await closeHandle();
    } finally {
      await openEntry?.hub?.close().catch(() => undefined);
    }
  }

  async closeAllProjects(closeHandle: (handle: ProjectHandle) => Promise<void>): Promise<void> {
    for (const entry of this.#openProjects.values()) {
      entry.closing = true;
    }
    await this.#lock.drainAll();
    const entries = [...this.#openProjects.entries()];
    this.#openProjects.clear();
    await Promise.allSettled(
      entries.map(async ([, entry]) => {
        try {
          await closeHandle(entry.handle);
        } finally {
          await entry.hub?.close().catch(() => undefined);
        }
      }),
    );
  }

  withGlobalExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.#lock.runGlobalExclusive(fn);
  }

  runProjectMutation<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    this.assertOpen();
    this.requireProject(projectId);
    return this.#lock.runProject(projectId, async () => {
      this.assertOpen();
      this.requireProject(projectId);
      return fn();
    });
  }

  async reloadGlobalHub(servers: readonly McpServerEntry[]): Promise<void> {
    await this.hub.reload(servers);
  }

  async replaceGlobalServers(servers: readonly McpServerEntry[]): Promise<void> {
    await this.withGlobalExclusive(async () => {
      const previousGlobal = getMcpServersRecord(this.store);
      const previousEntries = parseMcpConfig({ mcpServers: previousGlobal }).servers;
      const nextGlobal = normalizeMcpServerMap(servers);

      await this.hub.reload(servers);

      let previousProjects: ReturnType<EngineStore["listProjectMcpEntries"]>;
      let removedHttp: RemovedHttpMcpServer[];
      let cancellations: OAuthCancellationScope[];
      try {
        ({ previousProjects, removedHttp, cancellations } = this.store.transaction(() => {
          const prevProjects = this.store.listProjectMcpEntries();
          const removed = findRemovedHttpMcpServers(previousGlobal, nextGlobal);
          const scopes = collectGlobalMcpOAuthCancellations(this.store, removed);
          this.store.setKv(KV_MCP_SERVERS, nextGlobal);
          pruneOrphanProjectMcpOverrides(this.store, nextGlobal);
          return { previousProjects: prevProjects, removedHttp: removed, cancellations: scopes };
        }));
      } catch (error) {
        await this.hub.reload(previousEntries).catch(() => undefined);
        throw error;
      }

      try {
        await this.syncAllOpenProjectsUnlocked();
      } catch (error) {
        this.store.transaction(() => {
          this.store.setKv(KV_MCP_SERVERS, previousGlobal);
          for (const project of previousProjects) {
            const current = this.store.getProjectMcpServers(project.id);
            if (!deepEqualJson(current, project.servers)) {
              this.store.setProjectMcpServers(project.id, project.servers ?? null);
            }
          }
        });
        await this.hub.reload(previousEntries).catch(() => undefined);
        await this.syncAllOpenProjectsUnlocked().catch(() => undefined);
        throw error;
      }

      await this.cleanupRemovedOAuth(removedHttp, cancellations);
    });
  }

  async syncMcpExtensions(): Promise<void> {
    await Promise.all(
      [...this.#openProjects.values()]
        .filter((entry) => !entry.closing)
        .map((entry) => entry.handle.syncMcpExtensions()),
    );
  }

  async syncAllOpenProjectsUnlocked(): Promise<void> {
    const projectIds = [
      ...new Set([...this.#openProjects.keys(), ...(this.#pool?.openingProjectIds() ?? [])]),
    ];
    await Promise.all(projectIds.map((projectId) => this.syncProjectUnlocked(projectId)));
  }

  async syncProject(projectId: string, recreateHub = false): Promise<void> {
    await this.#lock.runProject(projectId, () => this.syncProjectUnlocked(projectId, recreateHub));
  }

  async syncProjectUnlocked(projectId: string, recreateHub = false): Promise<void> {
    if (this.isClosed() || this.isDeletingProject(projectId)) return;
    await this.#pool?.waitForOpening(projectId).catch(() => undefined);
    if (this.isClosed() || this.isDeletingProject(projectId)) return;
    const entry = this.#openProjects.get(projectId);
    if (entry === undefined || entry.closing) return;

    const needsDedicated = hasDedicatedProjectMcpHub(this.store, projectId);
    if (!needsDedicated) {
      if (entry.hub !== undefined) {
        const oldHub = entry.hub;
        entry.hub = undefined;
        try {
          await entry.handle.rebindMcpHub(this.hub);
        } finally {
          await oldHub.close().catch(() => undefined);
        }
      } else {
        await entry.handle.syncMcpExtensions();
      }
      return;
    }

    const servers = resolveEffectiveProjectMcpForStore(this.store, projectId);
    if (entry.hub !== undefined && !recreateHub) {
      await entry.hub.reload(servers);
      await entry.handle.syncMcpExtensions();
      return;
    }

    const project = this.requireProject(projectId);
    const prevHub = entry.hub;
    const nextHub = this.#createProjectHub(project, servers);
    try {
      await nextHub.start();
      if (
        this.isClosed() ||
        this.isDeletingProject(projectId) ||
        entry.closing ||
        this.#openProjects.get(projectId) !== entry
      ) {
        await nextHub.close().catch(() => undefined);
        return;
      }
      entry.hub = nextHub;
      await entry.handle.rebindMcpHub(nextHub);
      await prevHub?.close().catch(() => undefined);
    } catch (error) {
      if (entry.hub === nextHub) {
        entry.hub = prevHub;
      }
      await nextHub.close().catch(() => undefined);
      throw error;
    }
  }

  async updateProjectRoots(projectId: string, workspaces: readonly string[]): Promise<void> {
    await this.#lock.runProject(projectId, async () => {
      if (this.isClosed() || this.isDeletingProject(projectId)) return;
      const entry = this.#openProjects.get(projectId);
      if (entry !== undefined && !entry.closing && entry.hub !== undefined) {
        await entry.hub.updateRoots(workspaces);
      }
    });
  }

  async reconnectServerOnProject(
    projectId: string,
    serverName: string,
    options?: { readonly ensureOpen?: boolean },
  ): Promise<McpServerSnapshot[] | undefined> {
    if (this.isClosed() || this.isDeletingProject(projectId)) return undefined;
    if (
      options?.ensureOpen === true &&
      !this.#openProjects.has(projectId) &&
      hasDedicatedProjectMcpHub(this.store, projectId)
    ) {
      await this.#pool?.openProject(projectId);
    }
    return this.#lock.runProject(projectId, async () => {
      if (this.isClosed() || this.isDeletingProject(projectId)) return undefined;
      await this.#pool?.waitForOpening(projectId).catch(() => undefined);
      if (this.isClosed() || this.isDeletingProject(projectId)) return undefined;
      const entry = this.#openProjects.get(projectId);
      if (entry !== undefined && !entry.closing && entry.hub !== undefined) {
        if (!entry.hub.status().some((snap) => snap.name === serverName && snap.enabled)) {
          return entry.hub.status();
        }
        const snapshots = await entry.hub.reconnect(serverName);
        await entry.handle.syncMcpExtensions();
        return snapshots;
      }
      if (!hasDedicatedProjectMcpHub(this.store, projectId)) {
        const snapshots = await this.hub.reconnect(serverName);
        if (entry !== undefined && !entry.closing) {
          await entry.handle.syncMcpExtensions();
        }
        return snapshots;
      }
      return undefined;
    });
  }

  async reconnectServerOnProjectHubs(
    serverName: string,
    storeKey?: string,
    excludeProjectId?: string,
  ): Promise<void> {
    const projectIds = [
      ...new Set([...this.#openProjects.keys(), ...(this.#pool?.openingProjectIds() ?? [])]),
    ].filter((id) => id !== excludeProjectId);
    await Promise.all(
      projectIds.map((projectId) =>
        this.#lock.runProject(projectId, async () => {
          if (this.isClosed() || this.isDeletingProject(projectId)) return;
          await this.#pool?.waitForOpening(projectId).catch(() => undefined);
          if (this.isClosed() || this.isDeletingProject(projectId)) return;
          const entry = this.#openProjects.get(projectId);
          if (
            entry !== undefined &&
            !entry.closing &&
            entry.hub?.status().some((snap) => snap.name === serverName && snap.enabled)
          ) {
            if (storeKey !== undefined) {
              const effective = resolveEffectiveProjectMcpForStore(this.store, projectId);
              const server = effective.find((item) => item.name === serverName);
              if (
                server === undefined ||
                !("url" in server.config) ||
                mcpOAuthStoreKey(serverName, server.config.url) !== storeKey
              ) {
                return;
              }
            }
            await entry.hub.reconnect(serverName).catch(() => undefined);
            await entry.handle.syncMcpExtensions();
          }
        }),
      ),
    );
  }

  cancelOAuthForServers(serverNames: readonly string[], scopeKey?: string): Promise<void> {
    return this.oauthSessions.cancelAllForServers(serverNames, scopeKey);
  }

  cancelProjectOAuth(projectId: string): Promise<void> {
    return this.oauthSessions.cancelForScope(projectMcpOAuthScope(projectId));
  }

  async cleanupRemovedOAuth(
    removed: readonly RemovedHttpMcpServer[],
    cancellations?: readonly OAuthCancellationScope[],
    cancelServerNames?: readonly string[],
  ): Promise<void> {
    if (cancellations !== undefined) {
      for (const scope of cancellations) {
        if (scope.serverNames.length > 0) {
          await this.cancelOAuthForServers(scope.serverNames, scope.scopeKey);
        }
      }
    } else {
      const cancelNames = cancelServerNames ?? removed.map((entry) => entry.name);
      if (cancelNames.length > 0) {
        await this.cancelOAuthForServers(cancelNames);
      }
    }
    if (removed.length === 0) return;

    const referencedKeys = collectReferencedOAuthKeys(this.store);
    const removedKeys = new Set<string>();
    for (const entry of removed) {
      const key = mcpOAuthStoreKey(entry.name, entry.url);
      if (removedKeys.has(key) || referencedKeys.has(key)) continue;
      removedKeys.add(key);
      await this.oauthStore.remove(entry.name, entry.url);
    }
  }

  drainAll(): Promise<void> {
    return this.#lock.drainAll();
  }

  #createProjectHub(project: ProjectSummary, servers: readonly McpServerEntry[]): McpHub {
    const paths = projectPaths(this.layout, project.id);
    const mergedEnv =
      project.env === undefined ? this.env : { ...(this.env ?? {}), ...project.env };
    return createMcpHub({
      servers,
      cwd: project.workspaces[0],
      env: mergedEnv,
      roots: () => this.store.getProject(project.id)?.workspaces ?? project.workspaces,
      oauthStore: this.oauthStore,
      logPath: join(paths.logsDir, "mcp.log"),
      ...(this.#deps.createMcpTransport === undefined
        ? {}
        : { createTransport: this.#deps.createMcpTransport }),
    });
  }
}
