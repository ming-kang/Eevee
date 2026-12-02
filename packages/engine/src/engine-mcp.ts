import {
  isRecord,
  isStringRecord,
  type McpServerSnapshot,
  parseMcpConfig,
  synthesizeOfflineMcpSnapshots,
  validateMcpServerEntry,
} from "@eevee/agent";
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
import { GLOBAL_SCOPE, projectScope, scopedMcpOAuth } from "./engine-mcp-oauth.ts";
import {
  findRemovedHttpMcpServers,
  type McpCoordinator,
  resolveEffectiveProjectMcp,
} from "./mcp-coordinator.ts";
import { projectMcpOAuthScope } from "./mcp-oauth-sessions.ts";
import type { KeyedSerialQueue } from "./serial-queue.ts";

export type EngineMcpDeps = {
  readonly mcp: McpCoordinator;
  readonly mutationQueue: KeyedSerialQueue;
};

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

function getMcpState(mcp: McpCoordinator): McpStateResponse {
  return {
    servers: redactMcpServerMap(mcp.getGlobalServers()),
    status: mcp.hub.status().map((snap) => toSnapshotPayload(snap, "global")),
  };
}

function getMcpLogs(mcp: McpCoordinator, serverName: string): McpLogsResponse {
  const configured = mcp.getGlobalServers();
  const hasStatus = mcp.hub.status().some((snap) => snap.name === serverName);
  if (!Object.hasOwn(configured, serverName) && !hasStatus) {
    throw new EngineError(404, "mcp_server_not_found", `Unknown MCP server "${serverName}"`);
  }
  return {
    server: serverName,
    lines: [...mcp.hub.getServerLogs(serverName)],
    logPath: mcp.logPathFor(),
  };
}

async function replaceMcpServersUnlocked(
  mcp: McpCoordinator,
  servers: Record<string, unknown>,
): Promise<McpStateResponse> {
  const parsed = parseMcpConfig({ mcpServers: servers });
  if (parsed.errors.length > 0) {
    throw new EngineError(400, "invalid_mcp_config", parsed.errors.join("; "));
  }
  await mcp.replaceGlobalServers(parsed.servers);
  return getMcpState(mcp);
}

async function putMcpConfig(
  deps: EngineMcpDeps,
  input: PutGlobalMcpConfigRequest,
): Promise<McpStateResponse> {
  return deps.mutationQueue.enqueue("global", async () => {
    deps.mcp.assertOpen();
    const restored = restoreMcpServerMap(input.servers, deps.mcp.getGlobalServers());
    return replaceMcpServersUnlocked(deps.mcp, restored);
  });
}

async function upsertMcpServer(
  deps: EngineMcpDeps,
  name: string,
  input: UpsertGlobalMcpServerRequest,
): Promise<McpStateResponse> {
  return deps.mutationQueue.enqueue("global", async () => {
    deps.mcp.assertOpen();
    const current = deps.mcp.getGlobalServers();
    const restored = restoreMcpServerEntry(
      input.config,
      Object.hasOwn(current, name) ? current[name] : undefined,
    );
    const validated = validateMcpServerEntry(name, restored);
    if (typeof validated === "string") {
      throw new EngineError(400, "invalid_mcp_config", validated);
    }
    return replaceMcpServersUnlocked(deps.mcp, {
      ...current,
      [name]: { ...validated },
    });
  });
}

async function patchMcpServer(
  deps: EngineMcpDeps,
  name: string,
  input: PatchMcpServerRequest,
): Promise<McpStateResponse> {
  const patch = parseWithSchema(PatchMcpServerRequestSchema, input, "PatchMcpServerRequest");
  return deps.mutationQueue.enqueue("global", async () => {
    deps.mcp.assertOpen();
    const current = deps.mcp.getGlobalServers();
    const patched = applyMcpServerPatch(
      Object.hasOwn(current, name) ? current[name] : undefined,
      patch,
    );
    const validated = validateMcpServerEntry(name, patched);
    if (typeof validated === "string") {
      throw new EngineError(400, "invalid_mcp_config", validated);
    }
    return replaceMcpServersUnlocked(deps.mcp, {
      ...current,
      [name]: { ...validated },
    });
  });
}

async function deleteMcpServer(deps: EngineMcpDeps, name: string): Promise<McpStateResponse> {
  return deps.mutationQueue.enqueue("global", async () => {
    deps.mcp.assertOpen();
    const current = { ...deps.mcp.getGlobalServers() };
    if (!Object.hasOwn(current, name)) {
      throw new EngineError(404, "mcp_server_not_found", `Unknown MCP server "${name}"`);
    }
    delete current[name];
    return replaceMcpServersUnlocked(deps.mcp, current);
  });
}

async function reconnectMcp(
  mcp: McpCoordinator,
  input: ReconnectMcpRequest = {},
): Promise<ReconnectMcpResponse> {
  if (input.server !== undefined) {
    const server = mcp.hub.status().find((snapshot) => snapshot.name === input.server);
    if (server === undefined) {
      throw new EngineError(404, "mcp_server_not_found", `Unknown MCP server "${input.server}"`);
    }
    if (!server.enabled) {
      throw new EngineError(409, "mcp_server_disabled", `MCP server "${input.server}" is disabled`);
    }
  }
  const status = await mcp.hub.reconnect(input.server);
  await mcp.syncMcpExtensions();
  return { status: status.map((snap) => toSnapshotPayload(snap, "global")) };
}

function getProjectMcpState(mcp: McpCoordinator, projectId: string): ProjectMcpStateResponse {
  mcp.requireProject(projectId);
  const globalServers = mcp.getGlobalServers();
  const projectServers = mcp.store.getProjectMcpServers(projectId) ?? {};
  const { entries, effectiveServers } = resolveEffectiveProjectMcp(
    globalServers,
    projectServers,
    false,
  );
  const hub = mcp.getProjectHub(projectId);
  const snapshots = hub !== undefined ? hub.status() : synthesizeOfflineMcpSnapshots(entries);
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

async function mutateProjectMcpServers(
  mcp: McpCoordinator,
  projectId: string,
  buildNextServers: (
    current: Readonly<Record<string, McpServerEntryInput>>,
    globalServers: Readonly<Record<string, McpServerEntryInput>>,
  ) => Readonly<Record<string, unknown>>,
): Promise<ProjectMcpStateResponse> {
  return mcp.runProjectMutation(projectId, async () => {
    const globalServers = mcp.getGlobalServers();
    const previousProjectServers = mcp.store.getProjectMcpServers(projectId) ?? {};
    const nextProjectServers = buildNextServers(previousProjectServers, globalServers);
    const { effectiveServers: previousEffective } = resolveEffectiveProjectMcp(
      globalServers,
      previousProjectServers,
      false,
    );
    const { effectiveServers: nextEffective, normalizedProjectServers } =
      resolveEffectiveProjectMcp(globalServers, nextProjectServers, true);
    const removedHttp = findRemovedHttpMcpServers(previousProjectServers, normalizedProjectServers);
    const effectiveRemovedHttp = findRemovedHttpMcpServers(previousEffective, nextEffective);
    const cancelServerNames = [
      ...new Set([
        ...removedHttp.map((entry) => entry.name),
        ...effectiveRemovedHttp.map((entry) => entry.name),
      ]),
    ];

    mcp.store.setProjectMcpServers(
      projectId,
      Object.keys(normalizedProjectServers).length === 0 ? null : normalizedProjectServers,
    );
    try {
      await mcp.syncProjectUnlocked(projectId);
    } catch (error) {
      mcp.store.setProjectMcpServers(
        projectId,
        Object.keys(previousProjectServers).length === 0 ? null : previousProjectServers,
      );
      throw error;
    }

    await mcp.cleanupRemovedOAuth(
      removedHttp,
      cancelServerNames.length === 0
        ? []
        : [{ scopeKey: projectMcpOAuthScope(projectId), serverNames: cancelServerNames }],
    );
    return getProjectMcpState(mcp, projectId);
  });
}

async function reconnectProjectMcp(
  mcp: McpCoordinator,
  projectId: string,
  input: ReconnectMcpRequest = {},
): Promise<ReconnectMcpResponse> {
  mcp.requireProject(projectId);
  const globalServers = mcp.getGlobalServers();
  const projectServers = mcp.store.getProjectMcpServers(projectId) ?? {};
  const { entries } = resolveEffectiveProjectMcp(globalServers, projectServers, false);

  if (input.server !== undefined) {
    const target = entries.find((entry) => entry.name === input.server);
    if (target === undefined) {
      throw new EngineError(404, "mcp_server_not_found", `Unknown MCP server "${input.server}"`);
    }
    if (target.config.enabled === false) {
      throw new EngineError(409, "mcp_server_disabled", `MCP server "${input.server}" is disabled`);
    }
  }

  const hub = mcp.getProjectHub(projectId) ?? (await mcp.openProjectHub(projectId));
  const snapshots = await hub.reconnect(input.server);
  await mcp.syncMcpExtensions();
  return {
    status: snapshots.map((snap) =>
      toSnapshotPayload(snap, projectScopeOf(snap.name, globalServers, projectServers)),
    ),
  };
}

function getProjectMcpLogs(
  mcp: McpCoordinator,
  projectId: string,
  serverName: string,
): McpLogsResponse {
  mcp.requireProject(projectId);
  const globalServers = mcp.getGlobalServers();
  const projectServers = mcp.store.getProjectMcpServers(projectId) ?? {};
  const { effectiveServers } = resolveEffectiveProjectMcp(globalServers, projectServers, false);
  const hub = mcp.getProjectHub(projectId);
  const inEffective = Object.hasOwn(effectiveServers, serverName);
  const inHub = hub?.status().some((snap) => snap.name === serverName) ?? false;
  if (!inEffective && !inHub) {
    throw new EngineError(404, "mcp_server_not_found", `Unknown MCP server "${serverName}"`);
  }
  return {
    server: serverName,
    lines: hub === undefined ? [] : [...hub.getServerLogs(serverName)],
    logPath: mcp.logPathFor(projectId),
  };
}

function buildGlobalMcpHandle(deps: EngineMcpDeps): GlobalMcpHandle {
  const { mcp } = deps;
  const assertOpen = () => mcp.assertOpen();
  const oauth = scopedMcpOAuth(mcp, GLOBAL_SCOPE);
  return {
    getState: guardSync(assertOpen, () => getMcpState(mcp)),
    putConfig: guardAsync(assertOpen, (input) => putMcpConfig(deps, input)),
    upsertServer: guardAsync(assertOpen, (serverName, input) =>
      upsertMcpServer(deps, serverName, input),
    ),
    patchServer: guardAsync(assertOpen, (serverName, input) =>
      patchMcpServer(deps, serverName, input),
    ),
    deleteServer: guardAsync(assertOpen, (serverName) => deleteMcpServer(deps, serverName)),
    reconnect: guardAsync(assertOpen, (input = {}) => reconnectMcp(mcp, input)),
    getLogs: guardSync(assertOpen, (serverName) => getMcpLogs(mcp, serverName)),
    startOAuth: guardAsync(assertOpen, oauth.start),
    subscribeOAuth: guardSync(assertOpen, oauth.subscribe),
    submitOAuthInput: guardSync(assertOpen, oauth.submitInput),
    cancelOAuth: guardSync(assertOpen, oauth.cancel),
    logoutOAuth: guardAsync(assertOpen, oauth.logout),
  };
}

function buildProjectMcpHandle(mcp: McpCoordinator, projectId: string): ProjectMcpHandle {
  const assertOpen = () => mcp.assertOpen();
  const oauth = scopedMcpOAuth(mcp, projectScope(projectId));
  return {
    getState: guardSync(assertOpen, () => getProjectMcpState(mcp, projectId)),
    putConfig: guardAsync(assertOpen, (input) =>
      mutateProjectMcpServers(mcp, projectId, (current, globalServers) =>
        restoreMcpServerMap(input.servers, current, globalServers),
      ),
    ),
    upsertServer: guardAsync(assertOpen, (serverName, input) =>
      mutateProjectMcpServers(mcp, projectId, (current, globalServers) =>
        restoreMcpServerMap({ ...current, [serverName]: input.config }, current, globalServers),
      ),
    ),
    patchServer: guardAsync(assertOpen, (serverName, input) => {
      const patch = parseWithSchema(PatchMcpServerRequestSchema, input, "PatchMcpServerRequest");
      return mutateProjectMcpServers(mcp, projectId, (current, globalServers) => {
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
      mutateProjectMcpServers(mcp, projectId, (current) => {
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
    reconnect: guardAsync(assertOpen, (input = {}) => reconnectProjectMcp(mcp, projectId, input)),
    getLogs: guardSync(assertOpen, (serverName) => getProjectMcpLogs(mcp, projectId, serverName)),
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
    return projectId === undefined ? globalHandle : buildProjectMcpHandle(deps.mcp, projectId);
  }

  return mcp;
}
