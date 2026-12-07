import { isRecord, isStringRecord } from "@eevee/agent";
import {
  type McpServerSnapshot,
  normalizeMcpServerMap,
  parseMcpConfig,
  resolveTransportSpec,
  synthesizeOfflineMcpSnapshots,
  validateMcpServerEntry,
} from "@eevee/mcp";
import {
  type LoginInputRequest,
  type McpLogsResponse,
  type McpServerEntryInput,
  type McpServerSnapshotPayload,
  type McpStateResponse,
  mergeRedactedHeaders,
  mergeRedactedRecord,
  type OkResponse,
  type PatchMcpServerRequest,
  PatchMcpServerRequestSchema,
  type ProjectMcpStateResponse,
  type PutGlobalMcpConfigRequest,
  type PutMcpConfigRequest,
  parseWithSchema,
  type ReconnectMcpRequest,
  type ReconnectMcpResponse,
  type StartLoginResponse,
  type UpsertGlobalMcpServerRequest,
  type UpsertMcpServerRequest,
} from "@eevee/protocol";
import {
  redactMcpServerMap,
  restoreMcpServerEntry,
  restoreMcpServerMap,
} from "./config-redaction.ts";
import { EngineError, guardAsync, guardSync } from "./engine-error.ts";
import type { EngineMcpDeps } from "./engine-mcp-deps.ts";
import {
  getMcpServersRecord,
  KV_MCP_SERVERS,
  pruneOrphanProjectMcpOverrides,
  resolveEffectiveProjectMcp,
} from "./mcp-config.ts";
import {
  findMcpServer,
  GLOBAL_MCP_SCOPE,
  type McpScope,
  type McpScopeState,
  mcpServerLogPath,
  projectMcpScope,
  readMcpScope,
  scopeProjectId,
} from "./mcp-scope.ts";
import type { LoginSseFrame } from "./provider-login.ts";

export type { EngineMcpDeps };

export type ScopedMcpHandle<
  TState extends McpStateResponse | ProjectMcpStateResponse =
    | McpStateResponse
    | ProjectMcpStateResponse,
  TPutInput extends PutMcpConfigRequest = PutMcpConfigRequest,
  TUpsertInput extends UpsertMcpServerRequest = UpsertMcpServerRequest,
> = {
  getState(): TState;
  putConfig(input: TPutInput): Promise<TState>;
  upsertServer(serverName: string, input: TUpsertInput): Promise<TState>;
  patchServer(serverName: string, input: PatchMcpServerRequest): Promise<TState>;
  deleteServer(serverName: string): Promise<TState>;
  reconnect(input?: ReconnectMcpRequest): Promise<ReconnectMcpResponse>;
  getLogs(serverName: string): McpLogsResponse;
  startLogin(serverName: string): Promise<StartLoginResponse>;
  subscribeLogin(
    serverName: string,
    sessionId: string,
    onFrame: (frame: LoginSseFrame) => void,
  ): () => void;
  submitLoginInput(serverName: string, sessionId: string, input: LoginInputRequest): OkResponse;
  cancelLogin(serverName: string, sessionId: string): OkResponse;
  logout(serverName: string): Promise<OkResponse>;
};

export type GlobalMcpHandle = ScopedMcpHandle<
  McpStateResponse,
  PutGlobalMcpConfigRequest,
  UpsertGlobalMcpServerRequest
>;

export type ProjectMcpHandle = ScopedMcpHandle<
  ProjectMcpStateResponse,
  PutMcpConfigRequest,
  UpsertMcpServerRequest
>;

export type EngineMcpAccessor = {
  (): GlobalMcpHandle;
  (projectId: string): ProjectMcpHandle;
  (projectId?: string): GlobalMcpHandle | ProjectMcpHandle;
};

const NULLABLE_SCALAR_FIELDS = [
  "description",
  "timeout",
  "exposure",
  "command",
  "cwd",
  "url",
] as const;

function applyMcpServerPatch(
  current: McpServerEntryInput | undefined,
  patch: PatchMcpServerRequest,
  fallback?: McpServerEntryInput,
): Record<string, unknown> {
  const next: Record<string, unknown> = current === undefined ? {} : structuredClone(current);

  if (patch.type !== undefined) {
    next.type = patch.type;
    if (patch.type === "stdio") {
      if (patch.url === undefined) delete next.url;
      if (patch.headers === undefined) delete next.headers;
    } else {
      if (patch.command === undefined) delete next.command;
      if (patch.args === undefined) delete next.args;
      if (patch.env === undefined) delete next.env;
      if (patch.cwd === undefined) delete next.cwd;
    }
  }

  for (const field of NULLABLE_SCALAR_FIELDS) {
    const value = patch[field];
    if (value === null) {
      delete next[field];
    } else if (value !== undefined) {
      next[field] = value;
    }
  }

  if (patch.enabled !== undefined) {
    next.enabled = patch.enabled;
  }

  if (patch.args === null) {
    delete next.args;
  } else if (patch.args !== undefined) {
    next.args = [...patch.args];
  }

  if (patch.toolExposure === null) {
    delete next.toolExposure;
  } else if (patch.toolExposure !== undefined) {
    const merged: Record<string, unknown> = isRecord(next.toolExposure)
      ? { ...next.toolExposure }
      : {};
    for (const [toolName, exposure] of Object.entries(patch.toolExposure)) {
      if (exposure === null) {
        delete merged[toolName];
      } else {
        merged[toolName] = exposure;
      }
    }
    if (Object.keys(merged).length === 0) {
      delete next.toolExposure;
    } else {
      next.toolExposure = merged;
    }
  }

  if (patch.roles === null) {
    delete next.roles;
  } else if (patch.roles !== undefined) {
    const merged: Record<string, boolean> = {};
    if (isRecord(next.roles)) {
      if (typeof next.roles.router === "boolean") merged.router = next.roles.router;
      if (typeof next.roles.worker === "boolean") merged.worker = next.roles.worker;
    }
    if (patch.roles.router === null) {
      delete merged.router;
    } else if (patch.roles.router !== undefined) {
      merged.router = patch.roles.router;
    }
    if (patch.roles.worker === null) {
      delete merged.worker;
    } else if (patch.roles.worker !== undefined) {
      merged.worker = patch.roles.worker;
    }
    if (Object.keys(merged).length === 0) {
      delete next.roles;
    } else {
      next.roles = merged;
    }
  }

  if (patch.env === null) {
    delete next.env;
  } else if (patch.env !== undefined) {
    const secretSource =
      current !== undefined && "env" in current
        ? current.env
        : fallback !== undefined && "env" in fallback
          ? fallback.env
          : undefined;
    const merged: Record<string, string> = isStringRecord(next.env) ? { ...next.env } : {};
    const updates: Record<string, string> = {};
    for (const [key, value] of Object.entries(patch.env)) {
      if (value === null) {
        delete merged[key];
      } else {
        updates[key] = value;
      }
    }
    const resolved = mergeRedactedRecord(updates, secretSource) ?? {};
    for (const key of Object.keys(updates)) {
      const value = resolved[key];
      if (value !== undefined) {
        merged[key] = value;
      } else {
        delete merged[key];
      }
    }
    if (Object.keys(merged).length === 0) {
      delete next.env;
    } else {
      next.env = merged;
    }
  }

  if (patch.headers === null) {
    delete next.headers;
  } else if (patch.headers !== undefined) {
    const secretSource =
      current !== undefined && "headers" in current
        ? current.headers
        : fallback !== undefined && "headers" in fallback
          ? fallback.headers
          : undefined;
    const merged: Record<string, string> = isStringRecord(next.headers) ? { ...next.headers } : {};
    const updates: Record<string, string> = {};
    const deleteCaseInsensitive = (targetKey: string) => {
      const lower = targetKey.toLowerCase();
      for (const existingKey of Object.keys(merged)) {
        if (existingKey.toLowerCase() === lower) {
          delete merged[existingKey];
        }
      }
    };
    for (const [key, value] of Object.entries(patch.headers)) {
      if (value === null) {
        deleteCaseInsensitive(key);
      } else {
        updates[key] = value;
      }
    }
    const resolved = mergeRedactedHeaders(updates, secretSource) ?? {};
    for (const key of Object.keys(updates)) {
      deleteCaseInsensitive(key);
      const value = resolved[key];
      if (value !== undefined) {
        merged[key] = value;
      }
    }
    if (Object.keys(merged).length === 0) {
      delete next.headers;
    } else {
      next.headers = merged;
    }
  }

  return next;
}

function toSnapshotPayload(
  snap: McpServerSnapshot,
  scope: "global" | "project" | "override",
): McpServerSnapshotPayload {
  return {
    name: snap.name,
    status: snap.status,
    enabled: snap.enabled,
    ...(snap.description === undefined ? {} : { description: snap.description }),
    ...(snap.instructions === undefined ? {} : { instructions: snap.instructions }),
    toolCount: snap.toolCount,
    ...(snap.error === undefined ? {} : { error: snap.error }),
    transport: snap.transport,
    roles: { router: snap.roles.router, worker: snap.roles.worker },
    exposure: snap.exposure,
    hasResources: snap.hasResources,
    ...(snap.authRequired === undefined ? {} : { authRequired: snap.authRequired }),
    ...(snap.tools === undefined
      ? {}
      : {
          tools: snap.tools.map((tool) => ({
            name: tool.name,
            ...(tool.description === undefined ? {} : { description: tool.description }),
            exposure: tool.exposure,
          })),
        }),
    ...(snap.recentLogs === undefined ? {} : { recentLogs: [...snap.recentLogs] }),
    scope,
  };
}

function projectScopeOf(
  name: string,
  globalServers: Readonly<Record<string, unknown>>,
  projectServers: Readonly<Record<string, unknown>>,
): "global" | "project" | "override" {
  if (Object.hasOwn(projectServers, name)) {
    return Object.hasOwn(globalServers, name) ? "override" : "project";
  }
  return "global";
}

function scopeStatus(deps: EngineMcpDeps, state: McpScopeState): McpServerSnapshotPayload[] {
  const snapshots = state.view?.status() ?? synthesizeOfflineMcpSnapshots([...state.servers]);
  const projectId = scopeProjectId(state.scope);
  if (projectId === undefined) return snapshots.map((snap) => toSnapshotPayload(snap, "global"));
  const globalServers = getMcpServersRecord(deps.store);
  const projectServers = deps.store.getProjectMcpServers(projectId) ?? {};
  return snapshots.map((snap) =>
    toSnapshotPayload(snap, projectScopeOf(snap.name, globalServers, projectServers)),
  );
}

function getMcpState(deps: EngineMcpDeps): McpStateResponse {
  return {
    servers: redactMcpServerMap(getMcpServersRecord(deps.store)),
    status: scopeStatus(deps, readMcpScope(deps, GLOBAL_MCP_SCOPE)),
  };
}

function getScopeLogs(deps: EngineMcpDeps, scope: McpScope, serverName: string): McpLogsResponse {
  const state = readMcpScope(deps, scope);
  const entry = findMcpServer(state, serverName);
  if (entry === undefined && !(state.view?.has(serverName) ?? false)) {
    throw new EngineError(404, "mcp_server_not_found", `Unknown MCP server "${serverName}"`);
  }
  return {
    server: serverName,
    lines: state.view === undefined ? [] : [...state.view.logs(serverName)],
    logPath: mcpServerLogPath(state, entry, deps.runtime.globalLogPath),
  };
}

async function replaceMcpServers(
  deps: EngineMcpDeps,
  servers: Record<string, unknown>,
): Promise<McpStateResponse> {
  const parsed = parseMcpConfig({ mcpServers: servers });
  if (parsed.errors.length > 0) {
    throw new EngineError(400, "invalid_mcp_config", parsed.errors.join("; "));
  }
  const nextServers = normalizeMcpServerMap(parsed.servers);
  deps.store.transaction(() => {
    deps.store.setKv(KV_MCP_SERVERS, nextServers);
    pruneOrphanProjectMcpOverrides(deps.store, nextServers);
  });
  await deps.configApplied();
  return getMcpState(deps);
}

function enqueueGlobal<T>(deps: EngineMcpDeps, run: () => Promise<T>): Promise<T> {
  return deps.mutationQueue.enqueue("global", async () => {
    deps.assertOpen();
    return run();
  });
}

function putMcpConfig(
  deps: EngineMcpDeps,
  input: PutGlobalMcpConfigRequest,
): Promise<McpStateResponse> {
  return enqueueGlobal(deps, () =>
    replaceMcpServers(deps, restoreMcpServerMap(input.servers, getMcpServersRecord(deps.store))),
  );
}

function upsertMcpServer(
  deps: EngineMcpDeps,
  name: string,
  input: UpsertGlobalMcpServerRequest,
): Promise<McpStateResponse> {
  return enqueueGlobal(deps, () => {
    const current = getMcpServersRecord(deps.store);
    const restored = restoreMcpServerEntry(
      input.config,
      Object.hasOwn(current, name) ? current[name] : undefined,
    );
    const validated = validateMcpServerEntry(name, restored);
    if (typeof validated === "string") {
      throw new EngineError(400, "invalid_mcp_config", validated);
    }
    return replaceMcpServers(deps, { ...current, [name]: { ...validated } });
  });
}

function patchMcpServer(
  deps: EngineMcpDeps,
  name: string,
  input: PatchMcpServerRequest,
): Promise<McpStateResponse> {
  const patch = parseWithSchema(PatchMcpServerRequestSchema, input, "PatchMcpServerRequest");
  return enqueueGlobal(deps, () => {
    const current = getMcpServersRecord(deps.store);
    const patched = applyMcpServerPatch(
      Object.hasOwn(current, name) ? current[name] : undefined,
      patch,
    );
    const validated = validateMcpServerEntry(name, patched);
    if (typeof validated === "string") {
      throw new EngineError(400, "invalid_mcp_config", validated);
    }
    return replaceMcpServers(deps, { ...current, [name]: { ...validated } });
  });
}

function deleteMcpServer(deps: EngineMcpDeps, name: string): Promise<McpStateResponse> {
  return enqueueGlobal(deps, () => {
    const current = { ...getMcpServersRecord(deps.store) };
    if (!Object.hasOwn(current, name)) {
      throw new EngineError(404, "mcp_server_not_found", `Unknown MCP server "${name}"`);
    }
    delete current[name];
    return replaceMcpServers(deps, current);
  });
}

function assertReconnectable(
  snapshots: readonly McpServerSnapshot[],
  serverName: string | undefined,
): void {
  if (serverName === undefined) return;
  const server = snapshots.find((snapshot) => snapshot.name === serverName);
  if (server === undefined) {
    throw new EngineError(404, "mcp_server_not_found", `Unknown MCP server "${serverName}"`);
  }
  if (!server.enabled) {
    throw new EngineError(409, "mcp_server_disabled", `MCP server "${serverName}" is disabled`);
  }
}

async function reconnectScope(
  deps: EngineMcpDeps,
  scope: McpScope,
  input: ReconnectMcpRequest = {},
): Promise<ReconnectMcpResponse> {
  const before = readMcpScope(deps, scope);
  assertReconnectable(
    before.view?.status() ?? synthesizeOfflineMcpSnapshots([...before.servers]),
    input.server,
  );
  const projectId = scopeProjectId(scope);
  if (projectId !== undefined) await deps.openProject(projectId);
  const state = readMcpScope(deps, scope);
  if (state.view === undefined) {
    throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
  }
  await state.view.reconnect(input.server);
  await deps.configApplied(projectId);
  return { status: scopeStatus(deps, state) };
}

function getProjectMcpState(deps: EngineMcpDeps, projectId: string): ProjectMcpStateResponse {
  const state = readMcpScope(deps, projectMcpScope(projectId));
  const globalServers = getMcpServersRecord(deps.store);
  const projectServers = deps.store.getProjectMcpServers(projectId) ?? {};
  const { effectiveServers } = resolveEffectiveProjectMcp(globalServers, projectServers, false);
  return {
    globalServers: redactMcpServerMap(globalServers),
    projectServers: redactMcpServerMap(projectServers),
    effectiveServers: redactMcpServerMap(effectiveServers),
    status: scopeStatus(deps, state),
  };
}

function mutateProjectMcpServers(
  deps: EngineMcpDeps,
  projectId: string,
  buildNextServers: (
    current: Readonly<Record<string, McpServerEntryInput>>,
    globalServers: Readonly<Record<string, McpServerEntryInput>>,
  ) => Readonly<Record<string, unknown>>,
): Promise<ProjectMcpStateResponse> {
  deps.requireProject(projectId);
  return deps.mutationQueue.enqueue(`project-mcp:${projectId}`, async () => {
    deps.assertOpen();
    deps.requireProject(projectId);
    deps.store.transaction(() => {
      const globalServers = getMcpServersRecord(deps.store);
      const current = deps.store.getProjectMcpServers(projectId) ?? {};
      const { normalizedProjectServers } = resolveEffectiveProjectMcp(
        globalServers,
        buildNextServers(current, globalServers),
        true,
      );
      deps.store.setProjectMcpServers(
        projectId,
        Object.keys(normalizedProjectServers).length === 0 ? null : normalizedProjectServers,
      );
    });
    await deps.configApplied(projectId);
    return getProjectMcpState(deps, projectId);
  });
}

type ScopedMcpCommon = Pick<
  ScopedMcpHandle,
  | "reconnect"
  | "getLogs"
  | "startLogin"
  | "subscribeLogin"
  | "submitLoginInput"
  | "cancelLogin"
  | "logout"
>;

function buildScopeCommon(deps: EngineMcpDeps, scope: McpScope): ScopedMcpCommon {
  const { assertOpen, runtime } = deps;
  const key = (serverName: string) => JSON.stringify([scopeProjectId(scope), serverName]);
  const authSpec = (serverName: string) => {
    const state = readMcpScope(deps, scope);
    const entry = findMcpServer(state, serverName);
    if (entry === undefined)
      throw new EngineError(404, "mcp_server_not_found", "Unknown MCP server");
    const spec = resolveTransportSpec(entry, state.context);
    if (
      spec.transport !== "http" ||
      Object.keys(spec.entry.config.headers ?? {}).some(
        (name) => name.toLowerCase() === "authorization",
      )
    ) {
      throw new EngineError(400, "auth_unsupported", "This MCP server does not use OAuth");
    }
    return { spec, entry };
  };
  return {
    reconnect: guardAsync(assertOpen, (input = {}) => reconnectScope(deps, scope, input)),
    getLogs: guardSync(assertOpen, (serverName) => getScopeLogs(deps, scope, serverName)),
    startLogin: guardAsync(assertOpen, async (serverName) => {
      const { spec, entry } = authSpec(serverName);
      if (entry.config.enabled === false)
        throw new EngineError(409, "mcp_server_disabled", "MCP server is disabled");
      return runtime.loginSessions.startInteraction(
        key(serverName),
        "oauth",
        async (interaction) => {
          try {
            await runtime.oauth.signIn(spec, {
              signal: interaction.signal,
              open: (url) => interaction.notify({ type: "auth_url", url }),
              prompt: (signal) =>
                interaction.prompt({
                  type: "secret",
                  message: "Paste the redirect URL if the browser cannot reach the callback.",
                  signal,
                }),
            });
            await runtime.reconnectOAuth(spec);
            await deps.configApplied(scopeProjectId(scope));
          } catch {
            throw new Error(
              "MCP sign-in failed. Check the server's OAuth configuration and try again.",
            );
          }
        },
        serverName,
      );
    }),
    subscribeLogin: guardSync(assertOpen, (name, id, onFrame) =>
      runtime.loginSessions.subscribe(key(name), id, onFrame),
    ),
    submitLoginInput: guardSync(assertOpen, (name, id, input) =>
      runtime.loginSessions.submitInput(key(name), id, input),
    ),
    cancelLogin: guardSync(assertOpen, (name, id) => runtime.loginSessions.cancel(key(name), id)),
    logout: guardAsync(assertOpen, async (name) => {
      const { spec } = authSpec(name);
      if (runtime.loginSessions.hasActiveForProvider(key(name))) {
        throw new EngineError(409, "auth_in_progress", "MCP sign-in is already in progress");
      }
      await runtime.oauth.signOut(spec);
      await runtime.reconnectOAuth(spec);
      return { ok: true } as const;
    }),
  };
}

function buildGlobalMcpHandle(deps: EngineMcpDeps): GlobalMcpHandle {
  const { assertOpen } = deps;
  return {
    ...buildScopeCommon(deps, GLOBAL_MCP_SCOPE),
    getState: guardSync(assertOpen, () => getMcpState(deps)),
    putConfig: guardAsync(assertOpen, (input) => putMcpConfig(deps, input)),
    upsertServer: guardAsync(assertOpen, (serverName, input) =>
      upsertMcpServer(deps, serverName, input),
    ),
    patchServer: guardAsync(assertOpen, (serverName, input) =>
      patchMcpServer(deps, serverName, input),
    ),
    deleteServer: guardAsync(assertOpen, (serverName) => deleteMcpServer(deps, serverName)),
  };
}

function buildProjectMcpHandle(deps: EngineMcpDeps, projectId: string): ProjectMcpHandle {
  const { assertOpen } = deps;
  return {
    ...buildScopeCommon(deps, projectMcpScope(projectId)),
    getState: guardSync(assertOpen, () => getProjectMcpState(deps, projectId)),
    putConfig: guardAsync(assertOpen, (input) =>
      mutateProjectMcpServers(deps, projectId, (current, globalServers) =>
        restoreMcpServerMap(input.servers, current, globalServers),
      ),
    ),
    upsertServer: guardAsync(assertOpen, (serverName, input) =>
      mutateProjectMcpServers(deps, projectId, (current, globalServers) =>
        restoreMcpServerMap({ ...current, [serverName]: input.config }, current, globalServers),
      ),
    ),
    patchServer: guardAsync(assertOpen, (serverName, input) => {
      const patch = parseWithSchema(PatchMcpServerRequestSchema, input, "PatchMcpServerRequest");
      return mutateProjectMcpServers(deps, projectId, (current, globalServers) => {
        const existing = Object.hasOwn(current, serverName) ? current[serverName] : undefined;
        const fallback = Object.hasOwn(globalServers, serverName)
          ? globalServers[serverName]
          : undefined;
        return {
          ...current,
          [serverName]: applyMcpServerPatch(existing, patch, fallback),
        };
      });
    }),
    deleteServer: guardAsync(assertOpen, (serverName) =>
      mutateProjectMcpServers(deps, projectId, (current) => {
        if (!Object.hasOwn(current, serverName)) {
          throw new EngineError(
            404,
            "mcp_server_not_found",
            `Unknown project MCP server "${serverName}"`,
          );
        }
        const next = { ...current };
        delete next[serverName];
        return next;
      }),
    ),
  };
}

export function createEngineMcpAccessor(deps: EngineMcpDeps): EngineMcpAccessor {
  const globalHandle = buildGlobalMcpHandle(deps);

  function mcp(): GlobalMcpHandle;
  function mcp(projectId: string): ProjectMcpHandle;
  function mcp(projectId?: string): GlobalMcpHandle | ProjectMcpHandle;
  function mcp(projectId?: string): GlobalMcpHandle | ProjectMcpHandle {
    return projectId === undefined ? globalHandle : buildProjectMcpHandle(deps, projectId);
  }

  return mcp;
}
