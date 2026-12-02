import type { Models } from "@earendil-works/pi-ai";
import type { ProjectHandle } from "@eevee/core";
import type { ProjectSummary } from "@eevee/protocol";
import type { DataDirLayout } from "./data-dir.ts";
import type { EngineKnobs } from "./engine-config.ts";
import { toEngineError } from "./engine-error.ts";
import type { SkillsDeps } from "./engine-skills.ts";
import type { McpCoordinator } from "./mcp-coordinator.ts";
import type { ProjectPool } from "./project-pool.ts";
import type { EngineStore } from "./store.ts";
import type { WorkspaceFileIndex } from "./workspace-files.ts";

export type ProjectOpsDeps = {
  readonly layout: DataDirLayout;
  readonly store: EngineStore;
  readonly pool: ProjectPool;
  readonly mcp: McpCoordinator;
  readonly knobs: EngineKnobs;
  readonly models: () => Models;
  readonly skills: SkillsDeps;
  readonly workspaceIndex: WorkspaceFileIndex;
  readonly assertOpen: () => void;
  readonly requireProject: (projectId: string) => ProjectSummary;
};

export async function inProject<T>(
  deps: ProjectOpsDeps,
  projectId: string,
  run: (handle: ProjectHandle) => Promise<T>,
): Promise<T> {
  deps.assertOpen();
  const handle = await deps.pool.openProject(projectId);
  try {
    return await run(handle);
  } catch (error) {
    throw toEngineError(error);
  } finally {
    deps.pool.touch(projectId);
  }
}
