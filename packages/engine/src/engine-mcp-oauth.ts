import {
  type McpEnv,
  type McpHttpServerConfig,
  type McpServerEntry,
  type McpServerSnapshot,
  type McpView,
  mcpOAuthStoreKey,
} from "@eevee/mcp";
import type {
  McpOAuthEvent,
  McpOAuthInputRequest,
  OkResponse,
  StartMcpOAuthResponse,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import type { EngineMcpDeps } from "./engine-mcp-deps.ts";
import { globalMcpEntries, projectMcpEntries } from "./mcp-config.ts";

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

function scopeEntries(deps: EngineMcpDeps, scope: McpScope): McpServerEntry[] {
  if (scope.kind === "global") return globalMcpEntries(deps.store);
  deps.requireProject(scope.projectId);
  return projectMcpEntries(deps.store, scope.projectId);
}

function scopeView(deps: EngineMcpDeps, scope: McpScope): McpView | undefined {
  return scope.kind === "global" ? deps.runtime.global : deps.runtime.projectView(scope.projectId);
}

function scopeEnv(deps: EngineMcpDeps, scope: McpScope): McpEnv {
  if (scope.kind === "global") return deps.runtime.env;
  const projectEnv = deps.store.getProject(scope.projectId)?.env;
  return projectEnv === undefined ? deps.runtime.env : { ...deps.runtime.env, ...projectEnv };
}

function findHttpServer(
  deps: EngineMcpDeps,
  scope: McpScope,
  serverName: string,
): McpHttpServerConfig | undefined {
  const entry = scopeEntries(deps, scope).find((item) => item.name === serverName);
  return entry !== undefined && "url" in entry.config ? entry.config : undefined;
}

function requireHttpMcpServer(
  deps: EngineMcpDeps,
  scope: McpScope,
  serverName: string,
  requireEnabled: boolean,
): McpHttpServerConfig {
  const entry = scopeEntries(deps, scope).find((item) => item.name === serverName);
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
  const config = findHttpServer(deps, scope, serverName);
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
  let view = scopeView(deps, scope);
  if (view === undefined && scope.kind === "project") {
    await deps.openProject(scope.projectId);
    view = scopeView(deps, scope);
  }
  await view?.ready();
  assertServerConnected(view?.status(), serverName);
  await deps.configApplied();
}

function startMcpOAuth(
  deps: EngineMcpDeps,
  scope: McpScope,
  serverName: string,
): Promise<StartMcpOAuthResponse> {
  const config = requireHttpMcpServer(deps, scope, serverName, true);
  const storeKey = mcpOAuthStoreKey(serverName, config.url);
  const stillCurrent = (): boolean => {
    const current = findHttpServer(deps, scope, serverName);
    return (
      current !== undefined &&
      current.enabled !== false &&
      mcpOAuthStoreKey(serverName, current.url) === storeKey
    );
  };

  return deps.oauthSessions.start({
    storeKey,
    serverName,
    serverUrl: config.url,
    store: deps.runtime.oauthStore,
    ...(config.oauth === undefined ? {} : { settings: config.oauth }),
    env: scopeEnv(deps, scope),
    challenge: scopeView(deps, scope)?.authChallenge(serverName),
    beforeStart: () => {
      deps.assertOpen();
      requireHttpMcpServer(deps, scope, serverName, true);
      if (!stillCurrent()) {
        throw new EngineError(
          409,
          "mcp_server_changed",
          `MCP server "${serverName}" configuration changed before sign-in started`,
        );
      }
    },
    onComplete: async (name) => {
      if (scope.kind === "project") {
        if (deps.isClosed() || deps.isDeletingProject(scope.projectId)) return;
        if (deps.store.getProject(scope.projectId) === undefined || !stillCurrent()) return;
      }
      await reconnectAfterSignIn(deps, scope, name, storeKey);
    },
  });
}

async function logoutMcpOAuth(
  deps: EngineMcpDeps,
  scope: McpScope,
  serverName: string,
): Promise<OkResponse> {
  const config = requireHttpMcpServer(deps, scope, serverName, false);
  const storeKey = mcpOAuthStoreKey(serverName, config.url);
  await deps.oauthSessions.cancelWhere((key) => key === storeKey);
  await deps.runtime.oauthStore.remove(serverName, config.url);
  await deps.runtime.reconnectCredential(storeKey).catch(() => undefined);
  await deps.configApplied().catch(() => undefined);
  return { ok: true };
}

function assertScopeExists(deps: EngineMcpDeps, scope: McpScope): void {
  if (scope.kind === "project") deps.requireProject(scope.projectId);
}

export function scopedMcpOAuth(deps: EngineMcpDeps, scope: McpScope): ScopedMcpOAuth {
  return {
    start: (serverName) => startMcpOAuth(deps, scope, serverName),
    subscribe: (serverName, sessionId, onEvent) => {
      assertScopeExists(deps, scope);
      return deps.oauthSessions.subscribe(
        sessionStoreKey(deps, scope, serverName),
        sessionId,
        onEvent,
      );
    },
    submitInput: (serverName, sessionId, input) => {
      assertScopeExists(deps, scope);
      deps.oauthSessions.submitInput(
        sessionStoreKey(deps, scope, serverName),
        sessionId,
        input.redirectUrl,
      );
      return { ok: true };
    },
    cancel: (serverName, sessionId) => {
      assertScopeExists(deps, scope);
      deps.oauthSessions.cancel(sessionStoreKey(deps, scope, serverName), sessionId);
      return { ok: true };
    },
    logout: (serverName) => logoutMcpOAuth(deps, scope, serverName),
  };
}
