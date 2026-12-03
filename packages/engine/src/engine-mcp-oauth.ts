import { type McpHttpServerConfig, type McpServerSnapshot, mcpOAuthStoreKey } from "@eevee/mcp";
import type {
  McpOAuthEvent,
  McpOAuthInputRequest,
  OkResponse,
  StartMcpOAuthResponse,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import type { EngineMcpDeps } from "./engine-mcp-deps.ts";
import {
  findMcpScope,
  findMcpServer,
  type McpScope,
  type McpScopeState,
  readMcpScope,
} from "./mcp-scope.ts";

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

function findHttpServer(state: McpScopeState, serverName: string): McpHttpServerConfig | undefined {
  const entry = findMcpServer(state, serverName);
  return entry !== undefined && "url" in entry.config ? entry.config : undefined;
}

function requireHttpMcpServer(
  state: McpScopeState,
  serverName: string,
  requireEnabled: boolean,
): McpHttpServerConfig {
  const entry = findMcpServer(state, serverName);
  if (entry === undefined) {
    throw new EngineError(404, "mcp_server_not_found", `Unknown MCP server "${serverName}"`);
  }
  const { config } = entry;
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

function sessionStoreKey(deps: EngineMcpDeps, scope: McpScope, serverName: string): string {
  const config = findHttpServer(readMcpScope(deps, scope), serverName);
  if (config === undefined) {
    throw new EngineError(
      404,
      "mcp_oauth_session_not_found",
      `No MCP OAuth session for server "${serverName}"`,
    );
  }
  return mcpOAuthStoreKey(serverName, config.url);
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

async function reconnectAfterSignIn(
  deps: EngineMcpDeps,
  scope: McpScope,
  serverName: string,
  storeKey: string,
): Promise<void> {
  await deps.runtime.reconnectCredential(storeKey);
  if (scope.kind === "project") await deps.openProject(scope.projectId);
  const { view } = readMcpScope(deps, scope);
  await view?.ready();
  assertServerConnected(view?.status(), serverName);
  await deps.configApplied();
}

function startMcpOAuth(
  deps: EngineMcpDeps,
  scope: McpScope,
  serverName: string,
): Promise<StartMcpOAuthResponse> {
  const state = readMcpScope(deps, scope);
  const config = requireHttpMcpServer(state, serverName, true);
  const storeKey = mcpOAuthStoreKey(serverName, config.url);
  const stillCurrent = (): boolean => {
    const current = findMcpScope(deps, scope);
    const http = current === undefined ? undefined : findHttpServer(current, serverName);
    return (
      http !== undefined &&
      http.enabled !== false &&
      mcpOAuthStoreKey(serverName, http.url) === storeKey
    );
  };

  return deps.oauthSessions.start({
    storeKey,
    serverName,
    serverUrl: config.url,
    store: deps.runtime.oauthStore,
    ...(config.oauth === undefined ? {} : { settings: config.oauth }),
    env: state.context.env,
    challenge: state.view?.authChallenge(serverName),
    beforeStart: () => {
      deps.assertOpen();
      requireHttpMcpServer(readMcpScope(deps, scope), serverName, true);
      if (!stillCurrent()) {
        throw new EngineError(
          409,
          "mcp_server_changed",
          `MCP server "${serverName}" configuration changed before sign-in started`,
        );
      }
    },
    onComplete: async (name) => {
      if (scope.kind === "project" && !stillCurrent()) return;
      await reconnectAfterSignIn(deps, scope, name, storeKey);
    },
  });
}

async function logoutMcpOAuth(
  deps: EngineMcpDeps,
  scope: McpScope,
  serverName: string,
): Promise<OkResponse> {
  const config = requireHttpMcpServer(readMcpScope(deps, scope), serverName, false);
  const storeKey = mcpOAuthStoreKey(serverName, config.url);
  await deps.oauthSessions.cancelWhere((key) => key === storeKey);
  await deps.runtime.oauthStore.remove(serverName, config.url);
  await deps.runtime.reconnectCredential(storeKey).catch(() => undefined);
  await deps.configApplied().catch(() => undefined);
  return { ok: true };
}

export function scopedMcpOAuth(deps: EngineMcpDeps, scope: McpScope): ScopedMcpOAuth {
  return {
    start: (serverName) => startMcpOAuth(deps, scope, serverName),
    subscribe: (serverName, sessionId, onEvent) =>
      deps.oauthSessions.subscribe(sessionStoreKey(deps, scope, serverName), sessionId, onEvent),
    submitInput: (serverName, sessionId, input) => {
      deps.oauthSessions.submitInput(
        sessionStoreKey(deps, scope, serverName),
        sessionId,
        input.redirectUrl,
      );
      return { ok: true };
    },
    cancel: (serverName, sessionId) => {
      deps.oauthSessions.cancel(sessionStoreKey(deps, scope, serverName), sessionId);
      return { ok: true };
    },
    logout: (serverName) => logoutMcpOAuth(deps, scope, serverName),
  };
}
