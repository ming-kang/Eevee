import {
  type McpHttpServerConfig,
  type McpServerConfig,
  type McpServerSnapshot,
  mcpOAuthStoreKey,
  validateMcpServerEntry,
} from "@eevee/agent";
import type {
  McpOAuthEvent,
  McpOAuthInputRequest,
  OkResponse,
  StartMcpOAuthResponse,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import { type McpCoordinator, resolveEffectiveProjectMcp } from "./mcp-coordinator.ts";
import { GLOBAL_MCP_OAUTH_SCOPE, projectMcpOAuthScope } from "./mcp-oauth-sessions.ts";

export type McpScope =
  | { readonly kind: "global" }
  | { readonly kind: "project"; readonly projectId: string };

export type ScopedMcpOAuth = {
  start(serverName: string): Promise<StartMcpOAuthResponse>;
  subscribe(
    serverName: string,
    sessionId: string,
    onEvent: (event: McpOAuthEvent) => void,
  ): () => void;
  submitInput(serverName: string, sessionId: string, input: McpOAuthInputRequest): OkResponse;
  cancel(serverName: string, sessionId: string): OkResponse;
  logout(serverName: string): Promise<OkResponse>;
};

export const GLOBAL_SCOPE: McpScope = { kind: "global" };

export function projectScope(projectId: string): McpScope {
  return { kind: "project", projectId };
}

function scopeKeyOf(scope: McpScope): string {
  return scope.kind === "global" ? GLOBAL_MCP_OAUTH_SCOPE : projectMcpOAuthScope(scope.projectId);
}

function assertScopeExists(mcp: McpCoordinator, scope: McpScope): void {
  if (scope.kind === "project") {
    mcp.requireProject(scope.projectId);
  }
}

function requireHttpMcpServer(
  mcp: McpCoordinator,
  scope: McpScope,
  serverName: string,
  requireEnabled: boolean,
): McpHttpServerConfig {
  let config: McpServerConfig;
  if (scope.kind === "global") {
    const servers = mcp.getGlobalServers();
    if (!Object.hasOwn(servers, serverName)) {
      throw new EngineError(404, "mcp_server_not_found", `Unknown MCP server "${serverName}"`);
    }
    const validated = validateMcpServerEntry(serverName, servers[serverName]);
    if (typeof validated === "string") {
      throw new EngineError(400, "invalid_mcp_config", validated);
    }
    config = validated;
  } else {
    mcp.requireProject(scope.projectId);
    const globalServers = mcp.getGlobalServers();
    const projectServers = mcp.store.getProjectMcpServers(scope.projectId) ?? {};
    const { entries } = resolveEffectiveProjectMcp(globalServers, projectServers, false);
    const entry = entries.find((item) => item.name === serverName);
    if (entry === undefined) {
      throw new EngineError(404, "mcp_server_not_found", `Unknown MCP server "${serverName}"`);
    }
    config = entry.config;
  }

  if (!("url" in config)) {
    throw new EngineError(
      400,
      "mcp_oauth_unsupported",
      `MCP server "${serverName}" does not use HTTP transport`,
    );
  }
  if (requireEnabled && config.enabled === false) {
    throw new EngineError(409, "mcp_server_disabled", `MCP server "${serverName}" is disabled`);
  }
  return config;
}

function assertServerConnected(
  snapshots: readonly McpServerSnapshot[] | undefined,
  serverName: string,
): void {
  const snap = snapshots?.find((item) => item.name === serverName);
  if (snap === undefined) {
    throw new EngineError(
      502,
      "mcp_reconnect_failed",
      `MCP server "${serverName}" was not found after OAuth reconnect`,
    );
  }
  if (snap.status !== "connected") {
    const detail = snap.error ? ` (${snap.error})` : "";
    throw new EngineError(
      502,
      "mcp_reconnect_failed",
      `MCP server "${serverName}" failed to reconnect after OAuth sign-in: status is "${snap.status}"${detail}`,
    );
  }
}

async function reconnectAfterMcpOAuth(
  mcp: McpCoordinator,
  scope: McpScope,
  serverName: string,
  serverUrl: string,
  options: { readonly reconnectProject?: boolean; readonly requireConnected?: boolean } = {},
): Promise<void> {
  const reconnectProject = options.reconnectProject ?? true;
  const requireConnected = options.requireConnected ?? true;
  const storeKey = mcpOAuthStoreKey(serverName, serverUrl);
  if (scope.kind === "global") {
    if (requireConnected) {
      const snapshots = await mcp.hub.reconnect(serverName);
      assertServerConnected(snapshots, serverName);
    } else {
      await mcp.hub.reconnect(serverName).catch(() => undefined);
    }
    await mcp.reconnectServerOnProjectHubs(serverName, storeKey);
    await mcp.syncMcpExtensions();
    return;
  }

  let usedGlobalHub = false;
  if (reconnectProject) {
    if (requireConnected) {
      const snapshots = await mcp.reconnectServerOnProject(scope.projectId, serverName, {
        ensureOpen: true,
      });
      assertServerConnected(snapshots, serverName);
      usedGlobalHub = mcp.getProjectHub(scope.projectId) === mcp.hub;
    } else {
      usedGlobalHub = mcp.getProjectHub(scope.projectId) === mcp.hub;
      await mcp.reconnectServerOnProject(scope.projectId, serverName).catch(() => undefined);
    }
  }
  const globalServers = mcp.getGlobalServers();
  const globalRaw = Object.hasOwn(globalServers, serverName)
    ? globalServers[serverName]
    : undefined;
  const globalConfig =
    globalRaw === undefined ? undefined : validateMcpServerEntry(serverName, globalRaw);
  const sharesGlobal =
    globalConfig !== undefined &&
    typeof globalConfig !== "string" &&
    "url" in globalConfig &&
    globalConfig.enabled !== false &&
    mcpOAuthStoreKey(serverName, globalConfig.url) === storeKey;

  if (sharesGlobal && !usedGlobalHub) {
    await mcp.hub.reconnect(serverName).catch(() => undefined);
  }
  await mcp.reconnectServerOnProjectHubs(serverName, storeKey, scope.projectId);
  if (sharesGlobal || usedGlobalHub) {
    await mcp.syncMcpExtensions();
  }
}

function startMcpOAuth(
  mcp: McpCoordinator,
  scope: McpScope,
  serverName: string,
): Promise<StartMcpOAuthResponse> {
  const config = requireHttpMcpServer(mcp, scope, serverName, true);
  const expectedStoreKey = mcpOAuthStoreKey(serverName, config.url);
  const challenge =
    scope.kind === "global"
      ? mcp.hub.getAuthChallenge(serverName)
      : mcp.getProjectHub(scope.projectId)?.getAuthChallenge(serverName);

  return mcp.oauthSessions.start({
    scopeKey: scopeKeyOf(scope),
    serverName,
    serverUrl: config.url,
    store: mcp.oauthStore,
    ...(config.oauth === undefined ? {} : { settings: config.oauth }),
    env: mcp.env,
    challenge,
    beforeStart: () => {
      mcp.assertOpen();
      const current = requireHttpMcpServer(mcp, scope, serverName, true);
      if (mcpOAuthStoreKey(serverName, current.url) !== expectedStoreKey) {
        throw new EngineError(
          409,
          "mcp_server_changed",
          `MCP server "${serverName}" configuration changed before sign-in started`,
        );
      }
    },
    onComplete: async (name) => {
      if (scope.kind === "project") {
        if (mcp.isClosed() || mcp.isDeletingProject(scope.projectId)) return;
        if (mcp.store.getProject(scope.projectId) === undefined) return;
        const { entries } = resolveEffectiveProjectMcp(
          mcp.getGlobalServers(),
          mcp.store.getProjectMcpServers(scope.projectId) ?? {},
          false,
        );
        const current = entries.find((item) => item.name === name);
        if (
          current === undefined ||
          !("url" in current.config) ||
          current.config.enabled === false ||
          mcpOAuthStoreKey(name, current.config.url) !== expectedStoreKey
        ) {
          return;
        }
      }
      await reconnectAfterMcpOAuth(mcp, scope, name, config.url);
    },
  });
}

async function logoutMcpOAuth(
  mcp: McpCoordinator,
  scope: McpScope,
  serverName: string,
): Promise<OkResponse> {
  const config = requireHttpMcpServer(mcp, scope, serverName, false);
  await mcp.oauthSessions.cancelForServer(serverName, scopeKeyOf(scope));
  await mcp.oauthStore.remove(serverName, config.url);
  if (scope.kind === "global") {
    if (config.enabled !== false) {
      await reconnectAfterMcpOAuth(mcp, scope, serverName, config.url, {
        requireConnected: false,
      });
    }
  } else {
    await reconnectAfterMcpOAuth(mcp, scope, serverName, config.url, {
      reconnectProject: config.enabled !== false,
      requireConnected: false,
    });
  }
  return { ok: true };
}

export function scopedMcpOAuth(mcp: McpCoordinator, scope: McpScope): ScopedMcpOAuth {
  const scopeKey = scopeKeyOf(scope);
  return {
    start: (serverName) => startMcpOAuth(mcp, scope, serverName),
    subscribe: (serverName, sessionId, onEvent) => {
      assertScopeExists(mcp, scope);
      return mcp.oauthSessions.subscribe(serverName, sessionId, onEvent, scopeKey);
    },
    submitInput: (serverName, sessionId, input) => {
      assertScopeExists(mcp, scope);
      mcp.oauthSessions.submitInput(serverName, sessionId, input.redirectUrl, scopeKey);
      return { ok: true };
    },
    cancel: (serverName, sessionId) => {
      assertScopeExists(mcp, scope);
      mcp.oauthSessions.cancel(serverName, sessionId, scopeKey);
      return { ok: true };
    },
    logout: (serverName) => logoutMcpOAuth(mcp, scope, serverName),
  };
}
