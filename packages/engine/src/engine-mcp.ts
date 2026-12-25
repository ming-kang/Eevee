import {
  conflictingMcpServer,
  type McpServerSnapshot,
  normalizeMcpServerMap,
  parseMcpConfig,
  resolveTransportSpec,
  synthesizeOfflineMcpSnapshots,
  validateMcpServerEntry,
} from "@eevee/mcp";
import {
  deepEqualJson,
  isMcpServerName,
  type LoginInputRequest,
  type McpLogsResponse,
  type McpServerEntryInput,
  type McpServerSnapshotPayload,
  type McpStateResponse,
  type OkResponse,
  type ProjectId,
  type ProjectMcpStateResponse,
  type PutGlobalMcpConfigRequest,
  type PutMcpConfigRequest,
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
import { commitConfig, enqueueConfigMutation } from "./engine-config.ts";
import { EngineError, guardAsync, guardSync } from "./engine-error.ts";
import type { EngineMcpDeps } from "./engine-mcp-deps.ts";
import {
  getMcpServersRecord,
  invalidMcpConfig,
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
import type { LoginFrame } from "./provider-login.ts";

export type ScopedMcpHandle<
  TState extends McpStateResponse | ProjectMcpStateResponse =
    | McpStateResponse
    | ProjectMcpStateResponse,
  TPutInput extends PutMcpConfigRequest = PutMcpConfigRequest,
  TUpsertInput extends UpsertMcpServerRequest = UpsertMcpServerRequest,
> = {
  getState(): TState;
  subscribe(listener: () => void): () => void;
  putConfig(input: TPutInput): Promise<TState>;
  upsertServer(serverName: string, input: TUpsertInput): Promise<TState>;
  deleteServer(serverName: string): Promise<TState>;
  reconnect(input?: ReconnectMcpRequest): Promise<ReconnectMcpResponse>;
  getLogs(serverName: string): McpLogsResponse;
  startLogin(serverName: string): Promise<StartLoginResponse>;
  subscribeLogin(
    serverName: string,
    sessionId: string,
    onFrame: (frame: LoginFrame) => void,
  ): () => void;
  submitLoginInput(serverName: string, sessionId: string, input: LoginInputRequest): OkResponse;
  cancelLogin(serverName: string, sessionId: string): OkResponse;
  logout(serverName: string): Promise<OkResponse>;
};

type GlobalMcpHandle = ScopedMcpHandle<
  McpStateResponse,
  PutGlobalMcpConfigRequest,
  UpsertGlobalMcpServerRequest
>;

type ProjectMcpHandle = ScopedMcpHandle<
  ProjectMcpStateResponse,
  PutMcpConfigRequest,
  UpsertMcpServerRequest
>;

export type EngineMcpAccessor = {
  (): GlobalMcpHandle;
  (projectId: ProjectId): ProjectMcpHandle;
  (projectId?: ProjectId): GlobalMcpHandle | ProjectMcpHandle;
};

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
    ...(snap.signedIn === undefined ? {} : { signedIn: snap.signedIn }),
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
  if (entry === undefined && !(state.view?.has(serverName) ?? false))
    throw unknownServer(serverName);
  return {
    server: serverName,
    lines: state.view === undefined ? [] : [...state.view.logs(serverName)],
    logPath: mcpServerLogPath(state, entry, deps.runtime.globalLogPath),
  };
}

async function commitMcpConfig<T extends McpStateResponse | ProjectMcpStateResponse>(
  deps: EngineMcpDeps,
  scope: McpScope,
  save: () => void,
  read: () => T,
): Promise<T> {
  const { saved, servers } = await commitConfig(deps, scopeProjectId(scope), () => {
    save();
    return { saved: read(), servers: readMcpScope(deps, scope).servers };
  });
  deps.assertOpen();
  const current = readMcpScope(deps, scope);
  return deepEqualJson(servers, current.servers)
    ? { ...saved, status: scopeStatus(deps, current) }
    : saved;
}

function commitGlobalMcp(deps: EngineMcpDeps, save: () => void) {
  return commitMcpConfig(deps, GLOBAL_MCP_SCOPE, save, () => getMcpState(deps));
}

function unknownServer(server: string): EngineError {
  return new EngineError("mcp_server_not_found", `Unknown MCP server "${server}"`, {
    params: { server },
  });
}

function assertServerName(server: string, names: Iterable<string>): void {
  if (!isMcpServerName(server)) {
    throw new EngineError(
      "mcp_server_name_invalid",
      `Invalid MCP server name "${server}" (use letters, digits, "_" and "-")`,
      { params: { server } },
    );
  }
  const other = conflictingMcpServer(server, names);
  if (other !== undefined) {
    throw new EngineError(
      "mcp_server_name_conflict",
      `MCP server "${server}" conflicts with "${other}": both use the same tool namespace`,
      { params: { server, other } },
    );
  }
}

function replaceMcpServers(deps: EngineMcpDeps, servers: Record<string, unknown>): void {
  const parsed = parseMcpConfig({ mcpServers: servers });
  if (parsed.errors.length > 0) throw invalidMcpConfig(parsed.errors);
  const nextServers = normalizeMcpServerMap(parsed.servers);
  deps.store.transaction(() => {
    deps.store.setKv(KV_MCP_SERVERS, nextServers);
    pruneOrphanProjectMcpOverrides(deps.store, nextServers);
  });
}

function putMcpConfig(
  deps: EngineMcpDeps,
  input: PutGlobalMcpConfigRequest,
): Promise<McpStateResponse> {
  return commitGlobalMcp(deps, () =>
    replaceMcpServers(deps, restoreMcpServerMap(input.servers, getMcpServersRecord(deps.store))),
  );
}

function upsertMcpServer(
  deps: EngineMcpDeps,
  name: string,
  input: UpsertGlobalMcpServerRequest,
): Promise<McpStateResponse> {
  return commitGlobalMcp(deps, () => {
    const current = getMcpServersRecord(deps.store);
    assertServerName(name, Object.keys(current));
    const restored = restoreMcpServerEntry(
      input.config,
      Object.hasOwn(current, name) ? current[name] : undefined,
    );
    const validated = validateMcpServerEntry(name, restored);
    if (typeof validated === "string") throw invalidMcpConfig([validated]);
    return replaceMcpServers(deps, { ...current, [name]: { ...validated } });
  });
}

function deleteMcpServer(deps: EngineMcpDeps, name: string): Promise<McpStateResponse> {
  return commitGlobalMcp(deps, () => {
    const current = { ...getMcpServersRecord(deps.store) };
    if (!Object.hasOwn(current, name)) throw unknownServer(name);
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
  if (server === undefined) throw unknownServer(serverName);
  if (!server.enabled) throw disabledServer(serverName);
}

function disabledServer(server: string): EngineError {
  return new EngineError("mcp_server_disabled", `MCP server "${server}" is disabled`, {
    params: { server },
  });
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
  const run = async (): Promise<ReconnectMcpResponse> => {
    const state = readMcpScope(deps, scope);
    if (state.view === undefined) {
      throw new EngineError("project_not_found", `Unknown project ${projectId}`);
    }
    await state.view.reconnect(input.server);
    await deps.configApplied(projectId);
    return { status: scopeStatus(deps, state) };
  };
  return projectId === undefined ? run() : deps.withProject(projectId, run);
}

function getProjectMcpState(deps: EngineMcpDeps, projectId: ProjectId): ProjectMcpStateResponse {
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
  projectId: ProjectId,
  buildNextServers: (
    current: Readonly<Record<string, McpServerEntryInput>>,
    globalServers: Readonly<Record<string, McpServerEntryInput>>,
  ) => Readonly<Record<string, unknown>>,
): Promise<ProjectMcpStateResponse> {
  deps.requireProject(projectId);
  return commitMcpConfig(
    deps,
    projectMcpScope(projectId),
    () => {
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
    },
    () => getProjectMcpState(deps, projectId),
  );
}

type ScopedMcpCommon = Pick<
  ScopedMcpHandle,
  | "subscribe"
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
    if (entry === undefined) throw unknownServer(serverName);
    const spec = resolveTransportSpec(entry, state.context);
    if (
      spec.transport !== "http" ||
      Object.keys(spec.entry.config.headers ?? {}).some(
        (name) => name.toLowerCase() === "authorization",
      )
    ) {
      throw new EngineError("auth_unsupported", "This MCP server does not use OAuth", {
        params: { provider: serverName },
      });
    }
    return { spec, entry };
  };
  return {
    subscribe: guardSync(
      assertOpen,
      (listener) => readMcpScope(deps, scope).view?.subscribe(listener) ?? (() => {}),
    ),
    reconnect: guardAsync(assertOpen, (input = {}) => reconnectScope(deps, scope, input)),
    getLogs: guardSync(assertOpen, (serverName) => getScopeLogs(deps, scope, serverName)),
    startLogin: guardAsync(assertOpen, (serverName) =>
      enqueueConfigMutation(deps, async () => {
        const { spec, entry } = authSpec(serverName);
        if (entry.config.enabled === false) throw disabledServer(serverName);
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
              throw new EngineError(
                "mcp_login_failed",
                "MCP sign-in failed. Check the server's OAuth configuration and try again.",
                { params: { server: serverName } },
              );
            }
          },
          serverName,
        );
      }),
    ),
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
        throw new EngineError("auth_in_progress", "MCP sign-in is already in progress", {
          params: { provider: name },
        });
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
    deleteServer: guardAsync(assertOpen, (serverName) => deleteMcpServer(deps, serverName)),
  };
}

function buildProjectMcpHandle(deps: EngineMcpDeps, projectId: ProjectId): ProjectMcpHandle {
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
      mutateProjectMcpServers(deps, projectId, (current, globalServers) => {
        assertServerName(serverName, Object.keys({ ...globalServers, ...current }));
        return restoreMcpServerMap(
          { ...current, [serverName]: input.config },
          current,
          globalServers,
        );
      }),
    ),
    deleteServer: guardAsync(assertOpen, (serverName) =>
      mutateProjectMcpServers(deps, projectId, (current) => {
        if (!Object.hasOwn(current, serverName)) throw unknownServer(serverName);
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
  function mcp(projectId: ProjectId): ProjectMcpHandle;
  function mcp(projectId?: ProjectId): GlobalMcpHandle | ProjectMcpHandle;
  function mcp(projectId?: ProjectId): GlobalMcpHandle | ProjectMcpHandle {
    return projectId === undefined ? globalHandle : buildProjectMcpHandle(deps, projectId);
  }

  return mcp;
}
