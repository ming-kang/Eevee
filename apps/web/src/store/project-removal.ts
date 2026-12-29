import type { ProjectId } from "@eevee/protocol";

type RemovalListener = (projectId: ProjectId) => void;
const listeners = new Set<RemovalListener>();

export function onProjectRemoved(listener: RemovalListener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyProjectRemoved(projectId: ProjectId) {
  for (const listener of listeners) listener(projectId);
}
