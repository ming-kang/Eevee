import { isRecord, isStringRecord } from "@eevee/agent";
import {
  type McpServerSnapshot,
  normalizeMcpServerMap,
  parseMcpConfig,
  synthesizeOfflineMcpSnapshots,
  validateMcpServerEntry,
} from "@eevee/mcp";
import {
  type McpLogsResponse,
  type McpOAuthEvent,
  type McpOAuthInputRequest,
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
  resolveRedactedSecret,
  type StartMcpOAuthResponse,
  type UpsertGlobalMcpServerRequest,
  type UpsertMcpServerRequest,
} from "@eevee/protocol";
import {
  redactMcpServerMap,
  restoreMcpServerEntry,
  restoreMcpServerMap,
} from "./config-redaction.ts";
import { EngineError, guardAsync, guardSync } from "./engine-error.ts";
import { type EngineMcpDeps, releaseUnreferencedOAuth } from "./engine-mcp-deps.ts";
import { GLOBAL_SCOPE, projectScope, scopedMcpOAuth } from "./engine-mcp-oauth.ts";
import {
  collectReferencedOAuthKeys,
  getMcpServersRecord,
  KV_MCP_SERVERS,
  projectMcpEntries,
  pruneOrphanProjectMcpOverrides,
  resolveEffectiveProjectMcp,
} from "./mcp-config.ts";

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
  startOAuth(serverName: string): Promise<StartMcpOAuthResponse>;
  subscribeOAuth(
    serverName: string,
    sessionId: string,
    onEvent: (event: McpOAuthEvent) => void,
  ): () => void;
  submitOAuthInput(serverName: string, sessionId: string, input: McpOAuthInputRequest): OkResponse;
  cancelOAuth(serverName: string, sessionId: string): OkResponse;
  logoutOAuth(serverName: string): Promise<OkResponse>;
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

const OAUTH_SCALAR_FIELDS = [
  "clientId",
  "callbackPort",
  "callbackUrl",
  "scope",
  "clientName",
  "clientRegistration",
  "authServerMetadataUrl",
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
      if (patch.oauth === undefined) delete next.oauth;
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

  if (patch.oauth === null) {
    delete next.oauth;
  } else if (patch.oauth !== undefined) {
    const secretSource =
      current !== undefined && "oauth" in current
        ? current.oauth?.clientSecret
        : fallback !== undefined && "oauth" in fallback
          ? fallback.oauth?.clientSecret
          : undefined;
    const merged: Record<string, unknown> = isRecord(next.oauth) ? { ...next.oauth } : {};
    for (const field of OAUTH_SCALAR_FIELDS) {
      const value = patch.oauth[field];
      if (value === null) {
        delete merged[field];
      } else if (value !== undefined) {
        merged[field] = value;
      }
    }
    if (patch.oauth.clientSecret === null) {
      delete merged.clientSecret;
    } else if (patch.oauth.clientSecret !== undefined) {
      const resolvedSecret = resolveRedactedSecret(patch.oauth.clientSecret, secretSource);
      if (resolvedSecret === undefined) {
        delete merged.clientSecret;
      } else {
        merged.clientSecret = resolvedSecret;
      }
    }
    if (Object.keys(merged).length === 0) {
      delete next.oauth;
    } else {
      next.oauth = merged;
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

function getMcpState(deps: EngineMcpDeps): McpStateResponse {
  return {
    servers: redactMcpServerMap(getMcpServersRecord(deps.store)),
    status: deps.runtime.global.status().map((snap) => toSnapshotPayload(snap, "global")),
  };
}

function getMcpLogs(deps: EngineMcpDeps, serverName: string): McpLogsResponse {
  const view = deps.runtime.global;
  if (!Object.hasOwn(getMcpServersRecord(deps.store), serverName) && !view.has(serverName)) {
    throw new EngineError(404, "mcp_server_not_found", `Unknown MCP server "${serverName}"`);
  }
  return {
    server: serverName,
    lines: [...view.logs(serverName)],
    logPath: deps.runtime.globalLogPath,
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
  const previousCredentials = collectReferencedOAuthKeys(deps.store);
  const nextServers = normalizeMcpServerMap(parsed.servers);
  deps.store.transaction(() => {
    deps.store.setKv(KV_MCP_SERVERS, nextServers);
    pruneOrphanProjectMcpOverrides(deps.store, nextServers);
  });
  await releaseUnreferencedOAuth(deps, previousCredentials);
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

async function reconnectMcp(
  deps: EngineMcpDeps,
  input: ReconnectMcpRequest = {},
): Promise<ReconnectMcpResponse> {
  const view = deps.runtime.global;
  assertReconnectable(view.status(), input.server);
  const status = await view.reconnect(input.server);
  await deps.configApplied();
  return { status: status.map((snap) => toSnapshotPayload(snap, "global")) };
}

function getProjectMcpState(deps: EngineMcpDeps, projectId: string): ProjectMcpStateResponse {
  deps.requireProject(projectId);
  const globalServers = getMcpServersRecord(deps.store);
  const projectServers = deps.store.getProjectMcpServers(projectId) ?? {};
  const { entries, effectiveServers } = resolveEffectiveProjectMcp(
    globalServers,
    projectServers,
    false,
  );
  const view = deps.runtime.projectView(projectId);
  const snapshots = view !== undefined ? view.status() : synthesizeOfflineMcpSnapshots(entries);
  const status = snapshots.map((snap) =>
    toSnapshotPayload(snap, projectScopeOf(snap.name, globalServers, projectServers)),
  );

  return {
    globalServers: redactMcpServerMap(globalServers),
    projectServers: redactMcpServerMap(projectServers),
    effectiveServers: redactMcpServerMap(effectiveServers),
    status,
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
    const previousCredentials = collectReferencedOAuthKeys(deps.store);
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
    await releaseUnreferencedOAuth(deps, previousCredentials);
    await deps.configApplied(projectId);
    return getProjectMcpState(deps, projectId);
  });
}

async function reconnectProjectMcp(
  deps: EngineMcpDeps,
  projectId: string,
  input: ReconnectMcpRequest = {},
): Promise<ReconnectMcpResponse> {
  deps.requireProject(projectId);
  const globalServers = getMcpServersRecord(deps.store);
  const projectServers = deps.store.getProjectMcpServers(projectId) ?? {};
  const { entries } = resolveEffectiveProjectMcp(globalServers, projectServers, false);
  assertReconnectable(synthesizeOfflineMcpSnapshots(entries), input.server);

  await deps.openProject(projectId);
  const view = deps.runtime.projectView(projectId);
  if (view === undefined) {
    throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
  }
  const snapshots = await view.reconnect(input.server);
  await deps.configApplied(projectId);
  return {
    status: snapshots.map((snap) =>
      toSnapshotPayload(snap, projectScopeOf(snap.name, globalServers, projectServers)),
    ),
  };
}

function getProjectMcpLogs(
  deps: EngineMcpDeps,
  projectId: string,
  serverName: string,
): McpLogsResponse {
  deps.requireProject(projectId);
  const view = deps.runtime.projectView(projectId);
  const entry = projectMcpEntries(deps.store, projectId).find((item) => item.name === serverName);
  if (entry === undefined && !(view?.has(serverName) ?? false)) {
    throw new EngineError(404, "mcp_server_not_found", `Unknown MCP server "${serverName}"`);
  }
  const usesSharedLog = entry !== undefined && "url" in entry.config;
  return {
    server: serverName,
    lines: view === undefined ? [] : [...view.logs(serverName)],
    logPath: usesSharedLog ? deps.runtime.globalLogPath : deps.runtime.projectLogPath(projectId),
  };
}

function buildGlobalMcpHandle(deps: EngineMcpDeps): GlobalMcpHandle {
  const { assertOpen } = deps;
  const oauth = scopedMcpOAuth(deps, GLOBAL_SCOPE);
  return {
    getState: guardSync(assertOpen, () => getMcpState(deps)),
    putConfig: guardAsync(assertOpen, (input) => putMcpConfig(deps, input)),
    upsertServer: guardAsync(assertOpen, (serverName, input) =>
      upsertMcpServer(deps, serverName, input),
    ),
    patchServer: guardAsync(assertOpen, (serverName, input) =>
      patchMcpServer(deps, serverName, input),
    ),
    deleteServer: guardAsync(assertOpen, (serverName) => deleteMcpServer(deps, serverName)),
    reconnect: guardAsync(assertOpen, (input = {}) => reconnectMcp(deps, input)),
    getLogs: guardSync(assertOpen, (serverName) => getMcpLogs(deps, serverName)),
    startOAuth: guardAsync(assertOpen, oauth.start),
    subscribeOAuth: guardSync(assertOpen, oauth.subscribe),
    submitOAuthInput: guardSync(assertOpen, oauth.submitInput),
    cancelOAuth: guardSync(assertOpen, oauth.cancel),
    logoutOAuth: guardAsync(assertOpen, oauth.logout),
  };
}

function buildProjectMcpHandle(deps: EngineMcpDeps, projectId: string): ProjectMcpHandle {
  const { assertOpen } = deps;
  const oauth = scopedMcpOAuth(deps, projectScope(projectId));
  return {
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
    reconnect: guardAsync(assertOpen, (input = {}) => reconnectProjectMcp(deps, projectId, input)),
    getLogs: guardSync(assertOpen, (serverName) => getProjectMcpLogs(deps, projectId, serverName)),
    startOAuth: guardAsync(assertOpen, oauth.start),
    subscribeOAuth: guardSync(assertOpen, oauth.subscribe),
    submitOAuthInput: guardSync(assertOpen, oauth.submitInput),
    cancelOAuth: guardSync(assertOpen, oauth.cancel),
    logoutOAuth: guardAsync(assertOpen, oauth.logout),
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
