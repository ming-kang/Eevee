import type { McpView } from "@eevee/mcp";
import type { ProjectSummary } from "@eevee/protocol";
import type { ConfigMutationDeps } from "./engine-config.ts";
import type { EngineMcpRuntime } from "./mcp-runtime.ts";
import type { EngineProjectSnapshot } from "./project-config-source.ts";
import type { EngineStore } from "./store.ts";

export type EngineMcpDeps = ConfigMutationDeps & {
  readonly store: EngineStore;
  readonly runtime: EngineMcpRuntime;
  readonly requireProject: (projectId: string) => ProjectSummary;
  readonly withProject: <T>(projectId: string, run: () => Promise<T>) => Promise<T>;
  readonly projectView: (projectId: string) => McpView | undefined;
  readonly projectSnapshot: (projectId: string) => EngineProjectSnapshot;
};
