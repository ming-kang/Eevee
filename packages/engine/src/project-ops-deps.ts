import type { Models } from "@earendil-works/pi-ai";
import type { ProjectHandle } from "@eevee/core";
import type { ProjectDetail, ProjectId } from "@eevee/protocol";
import type { DataDirLayout } from "./data-dir.ts";
import type { ConfigMutationDeps, EngineKnobs } from "./engine-config.ts";
import { toEngineError } from "./engine-error.ts";
import type { SkillsDeps } from "./engine-skills.ts";
import type { ProjectPool } from "./project-pool.ts";
import type { EngineStore } from "./store.ts";
import type { WorkspaceFileIndex } from "./workspace-files.ts";

export type ProjectOpsDeps = ConfigMutationDeps & {
  readonly layout: DataDirLayout;
  readonly store: EngineStore;
  readonly pool: ProjectPool;
  readonly knobs: EngineKnobs;
  readonly models: () => Models;
  readonly skills: SkillsDeps;
  readonly workspaceIndex: WorkspaceFileIndex;
  readonly requireProject: (projectId: ProjectId) => ProjectDetail;
};

export async function inProject<T>(
  deps: ProjectOpsDeps,
  projectId: ProjectId,
  run: (handle: ProjectHandle) => Promise<T>,
): Promise<T> {
  deps.assertOpen();
  const { handle, release } = await deps.pool.acquireProject(projectId);
  try {
    return await run(handle);
  } catch (error) {
    throw toEngineError(error);
  } finally {
    release();
  }
}
