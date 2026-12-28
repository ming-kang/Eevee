import type { ProjectId, ProjectSummary, Workspace, WorkspaceKey } from "@eevee/protocol";
import { useSyncExternalStore } from "react";

type InWorkspace = { readonly workspace: WorkspaceKey };

let revision = 0;
let shown: readonly Pick<ProjectSummary, "id" | "workspaces">[] = [];
const listeners = new Set<() => void>();
export const onProjectsRefresh = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function refreshProjects() {
  revision++;
  for (const listener of listeners) listener();
}

export const useProjectsRevision = () => useSyncExternalStore(onProjectsRefresh, () => revision);

export function setShownProjects(projects: typeof shown) {
  shown = projects;
}

export const workspaceCacheKey = (workspaces: readonly Workspace[]) =>
  workspaces.map(({ key, binding }) => `${key}.${binding}`).join(",");

export function knownItems<T extends InWorkspace>(
  workspaces: readonly Workspace[],
  items: readonly T[],
): T[] {
  const keys = new Set(workspaces.map(({ key }) => key));
  return items.filter(({ workspace }) => keys.has(workspace));
}

export function noticeWorkspaces(projectId: ProjectId, items: readonly InWorkspace[]) {
  const project = shown.find(({ id }) => id === projectId);
  if (project && knownItems(project.workspaces, items).length < items.length) refreshProjects();
}
