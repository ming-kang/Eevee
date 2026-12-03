import { type McpScopeContext, type McpServerEntry, type McpView, scopedLogPath } from "@eevee/mcp";
import type { EngineMcpDeps } from "./engine-mcp-deps.ts";
import { globalMcpEntries } from "./mcp-config.ts";

export type McpScope =
  | { readonly kind: "global" }
  | { readonly kind: "project"; readonly projectId: string };

export const GLOBAL_MCP_SCOPE: McpScope = { kind: "global" };

export function projectMcpScope(projectId: string): McpScope {
  return { kind: "project", projectId };
}

export function scopeProjectId(scope: McpScope): string | undefined {
  return scope.kind === "project" ? scope.projectId : undefined;
}

export type McpScopeState = {
  readonly scope: McpScope;
  readonly servers: readonly McpServerEntry[];
  readonly context: McpScopeContext;
  readonly view: McpView | undefined;
};

type McpScopeDeps = Pick<
  EngineMcpDeps,
  "store" | "runtime" | "requireProject" | "projectSnapshot" | "projectView"
>;

export function readMcpScope(deps: McpScopeDeps, scope: McpScope): McpScopeState {
  if (scope.kind === "global") {
    return {
      scope,
      servers: globalMcpEntries(deps.store),
      context: deps.runtime.globalContext(),
      view: deps.runtime.global,
    };
  }
  deps.requireProject(scope.projectId);
  const { config, mcpServers } = deps.projectSnapshot(scope.projectId);
  return {
    scope,
    servers: mcpServers,
    context: deps.runtime.projectContext(scope.projectId, config),
    view: deps.projectView(scope.projectId),
  };
}

export function findMcpScope(
  deps: McpScopeDeps & Pick<EngineMcpDeps, "isClosed" | "findProject">,
  scope: McpScope,
): McpScopeState | undefined {
  if (deps.isClosed()) return undefined;
  if (scope.kind === "project" && deps.findProject(scope.projectId) === undefined) {
    return undefined;
  }
  return readMcpScope(deps, scope);
}

export function findMcpServer(
  state: McpScopeState,
  serverName: string,
): McpServerEntry | undefined {
  return state.servers.find((entry) => entry.name === serverName);
}

export function mcpServerLogPath(
  state: McpScopeState,
  entry: McpServerEntry | undefined,
  sharedLogPath: string,
): string {
  const scoped =
    entry === undefined ? state.context.logPath : scopedLogPath(entry.config, state.context);
  return scoped ?? sharedLogPath;
}
