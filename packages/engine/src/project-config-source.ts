import type { ProjectConfig, ProjectConfigSource } from "@eevee/core";
import type { McpServerEntry } from "@eevee/mcp";
import type { ProjectDetail, ProjectId } from "@eevee/protocol";
import { type EngineKnobs, effectiveSkillsPolicy, readModelProfiles } from "./engine-config.ts";
import { EngineError } from "./engine-error.ts";
import { projectMcpEntries } from "./mcp-config.ts";
import { type EngineStore, mergeToolsSettings } from "./store.ts";

export type EngineProjectSnapshot = {
  readonly config: ProjectConfig;
  readonly mcpServers: readonly McpServerEntry[];
};

export type EngineProjectConfigSource = ProjectConfigSource & {
  snapshot(): EngineProjectSnapshot;
  close(): void;
};

function readProjectConfig(
  store: EngineStore,
  knobs: EngineKnobs,
  project: ProjectDetail,
): ProjectConfig {
  const [primary, ...rest] = project.workspaces;
  if (primary === undefined) {
    throw new Error(`Project ${project.id} has no workspaces`);
  }
  const { modelSlots, limits, tools, routerInstructions, genui } = knobs.current();
  return {
    title: project.title,
    workspaces: [primary, ...rest],
    env: project.env,
    sharedInstructions: project.sharedInstructions,
    routerInstructions:
      project.routerInstructions?.trim() || routerInstructions?.trim() || undefined,
    genui,
    modelSlots,
    modelProfiles: readModelProfiles(store),
    toolPolicy: mergeToolsSettings(tools, project.tools),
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
        throw new EngineError("project_not_found", `Unknown project ${projectId}`);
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
