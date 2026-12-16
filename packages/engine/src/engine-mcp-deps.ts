import type { McpView } from "@eevee/mcp";
import type { ProjectSummary } from "@eevee/protocol";
import type { EngineMcpRuntime } from "./mcp-runtime.ts";
import type { EngineProjectSnapshot } from "./project-config-source.ts";
import type { KeyedSerialQueue } from "./serial-queue.ts";
import type { EngineStore } from "./store.ts";

export type EngineMcpDeps = {
  readonly store: EngineStore;
  readonly runtime: EngineMcpRuntime;
  readonly mutationQueue: KeyedSerialQueue;
  readonly assertOpen: () => void;
  readonly requireProject: (projectId: string) => ProjectSummary;
  readonly openProject: (projectId: string) => Promise<unknown>;
  readonly projectView: (projectId: string) => McpView | undefined;
  readonly projectSnapshot: (projectId: string) => EngineProjectSnapshot;
  readonly configApplied: (projectId?: string) => Promise<void>;
};
