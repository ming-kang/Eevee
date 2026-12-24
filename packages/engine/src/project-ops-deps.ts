import type { Models } from "@earendil-works/pi-ai";
import type { ProjectDetail, ProjectId } from "@eevee/protocol";
import type { DataDirLayout } from "./data-dir.ts";
import type { ConfigMutationDeps, EngineKnobs } from "./engine-config.ts";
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
