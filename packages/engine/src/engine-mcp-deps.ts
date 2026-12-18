import type { McpView } from "@eevee/mcp";
import type { ProjectId, ProjectSummary } from "@eevee/protocol";
import type { ConfigMutationDeps } from "./engine-config.ts";
import type { EngineMcpRuntime } from "./mcp-runtime.ts";
import type { EngineProjectSnapshot } from "./project-config-source.ts";
import type { EngineStore } from "./store.ts";

export type EngineMcpDeps = ConfigMutationDeps & {
  readonly store: EngineStore;
  readonly runtime: EngineMcpRuntime;
  readonly requireProject: (projectId: ProjectId) => ProjectSummary;
  readonly withProject: <T>(projectId: ProjectId, run: () => Promise<T>) => Promise<T>;
  readonly projectView: (projectId: ProjectId) => McpView | undefined;
  readonly projectSnapshot: (projectId: ProjectId) => EngineProjectSnapshot;
};
