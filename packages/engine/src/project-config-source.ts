import type { ProjectConfig, ProjectConfigSource } from "@eevee/core";
import type { McpServerEntry } from "@eevee/mcp";
import type { ProjectDetail, ProjectId } from "@eevee/protocol";
import { type EngineKnobs, effectiveSkillsPolicy, readEngineSettings } from "./engine-config.ts";
import { EngineError } from "./engine-error.ts";
import { projectMcpEntries } from "./mcp-config.ts";
import type { EngineStore } from "./store.ts";

export type EngineProjectSnapshot = {
  readonly config: ProjectConfig;
  readonly mcpServers: readonly McpServerEntry[];
};

export type EngineProjectConfigSource = ProjectConfigSource & {
  snapshot(): EngineProjectSnapshot;
  close(): void;
};

function effectiveRouterInstructions(
  store: EngineStore,
  project: ProjectDetail,
): string | undefined {
  return (
    project.routerInstructions?.trim() ||
    readEngineSettings(store).routerInstructions?.trim() ||
    undefined
  );
}

function readProjectConfig(
  store: EngineStore,
  knobs: EngineKnobs,
  project: ProjectDetail,
): ProjectConfig {
  const [primary, ...rest] = project.workspaces;
  if (primary === undefined) {
    throw new EngineError(500, "invalid_project", `Project ${project.id} has no workspaces`);
  }
  const { modelSlots, limits } = knobs.current();
  const routerInstructions = effectiveRouterInstructions(store, project);
  const toolPolicy = knobs.toolPolicy(project.id);
  return {
    title: project.title,
    workspaces: [primary, ...rest],
    ...(project.env === undefined ? {} : { env: project.env }),
    ...(project.sharedInstructions === undefined
      ? {}
      : { sharedInstructions: project.sharedInstructions }),
    ...(routerInstructions === undefined ? {} : { routerInstructions }),
    modelSlots,
    modelProfiles: knobs.modelProfiles(),
    ...(toolPolicy === undefined ? {} : { toolPolicy }),
    skillPolicy: effectiveSkillsPolicy(store, project.id),
    limits,
  };
}

export function readEngineProjectSnapshot(
  store: EngineStore,
  knobs: EngineKnobs,
  project: ProjectDetail,
): EngineProjectSnapshot {
  return {
    config: readProjectConfig(store, knobs, project),
    mcpServers: projectMcpEntries(store, project.id),
  };
}

export function createProjectConfigSource(
  store: EngineStore,
  knobs: EngineKnobs,
  projectId: ProjectId,
  subscribeModels?: (listener: () => void) => () => void,
): EngineProjectConfigSource {
  const listeners = new Set<() => void>();
  let latest: EngineProjectSnapshot | undefined;
  let stale = true;

  const invalidate = () => {
    stale = true;
    for (const listener of [...listeners]) listener();
  };

  const unsubscribeStore = store.subscribe((change) => {
    if (change.scope === "project" && change.projectId !== projectId) return;
    invalidate();
  });
  const unsubscribeModels = subscribeModels?.(invalidate);

  const snapshot = (): EngineProjectSnapshot => {
    if (stale || latest === undefined) {
      const project = store.getProject(projectId);
      if (project !== undefined) latest = readEngineProjectSnapshot(store, knobs, project);
      if (latest === undefined) {
        throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
      }
      stale = false;
    }
    return latest;
  };

  return {
    snapshot,
    current: () => snapshot().config,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close: () => {
      unsubscribeStore();
      unsubscribeModels?.();
      listeners.clear();
    },
  };
}
