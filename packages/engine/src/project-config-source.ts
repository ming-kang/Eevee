import type { ProjectConfig, ProjectConfigSource } from "@eevee/core";
import type { ProjectSummary } from "@eevee/protocol";
import {
  type EngineKnobs,
  effectiveSkillsPolicy,
  readEngineSettings,
  readModelProfiles,
} from "./engine-config.ts";
import { EngineError } from "./engine-error.ts";
import type { EngineStore } from "./store.ts";

export type EngineProjectConfigSource = ProjectConfigSource & {
  close(): void;
};

function routerInstructions(store: EngineStore, project: ProjectSummary): string | undefined {
  return (
    project.instructions?.trim() ||
    readEngineSettings(store).routerInstructions?.trim() ||
    undefined
  );
}

function readProjectConfig(
  store: EngineStore,
  knobs: EngineKnobs,
  project: ProjectSummary,
): ProjectConfig {
  const instructions = routerInstructions(store, project);
  const toolPolicy = knobs.toolPolicy(project.id);
  return {
    title: project.title,
    workspaces: project.workspaces,
    ...(project.env === undefined ? {} : { env: project.env }),
    ...(project.memory === undefined ? {} : { memory: project.memory }),
    ...(instructions === undefined ? {} : { routerInstructions: instructions }),
    modelSlots: knobs.modelSlots(),
    modelProfiles: readModelProfiles(store),
    ...(toolPolicy === undefined ? {} : { toolPolicy }),
    skillPolicy: effectiveSkillsPolicy(store, project.id),
    limits: {
      maxActiveWorkers: knobs.maxActiveWorkers(),
      backgroundAfterMs: knobs.backgroundAfterMs(),
      routerContextTokens: knobs.routerContextTokens(),
      routerMemoryViewRatio: knobs.routerMemoryViewRatio(),
      workerContextTokens: knobs.workerContextTokens(),
      workerKeepRecentRatio: knobs.workerKeepRecentRatio(),
    },
  };
}

export function createProjectConfigSource(
  store: EngineStore,
  knobs: EngineKnobs,
  projectId: string,
): EngineProjectConfigSource {
  const listeners = new Set<() => void>();
  let snapshot: ProjectConfig | undefined;
  let stale = true;

  const unsubscribeStore = store.subscribe((change) => {
    if (change.scope === "project" && change.projectId !== projectId) return;
    stale = true;
    for (const listener of [...listeners]) listener();
  });

  return {
    current: () => {
      if (stale || snapshot === undefined) {
        const project = store.getProject(projectId);
        if (project !== undefined) snapshot = readProjectConfig(store, knobs, project);
        if (snapshot === undefined) {
          throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
        }
        stale = false;
      }
      return snapshot;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close: () => {
      unsubscribeStore();
      listeners.clear();
    },
  };
}
