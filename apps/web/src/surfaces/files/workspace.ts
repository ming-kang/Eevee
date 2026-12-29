import type { ProjectId, WorkspaceGitStatus } from "@eevee/protocol";
import { client } from "../../lib/client.ts";
import { projectStore, useProjects } from "../../store/projects-store.ts";
import { SharedStore, StoreCache, useShared } from "../../store/shared.ts";
import type { FileRef } from "./tree-model.ts";

type WorkspaceState = { git?: WorkspaceGitStatus[]; error?: unknown; pulse: number };
class WorkspaceChanges extends SharedStore<WorkspaceState> {
  #projectId: ProjectId;
  #request?: AbortController;
  constructor(projectId: ProjectId) {
    super({ pulse: 0 });
    this.#projectId = projectId;
  }
  refresh = () => {
    if (!this.retained) return;
    this.patch({ pulse: this.getSnapshot().pulse + 1 });
    this.#load();
  };
  #load() {
    this.#request?.abort();
    const request = new AbortController();
    this.#request = request;
    client.getProjectGitStatus(this.#projectId, request.signal).then(
      (data) => {
        if (!request.signal.aborted) this.patch({ git: data.workspaces, error: undefined });
      },
      (error) => {
        if (!request.signal.aborted) this.patch({ error });
      },
    );
  }
  protected start(signal: AbortSignal) {
    const feed = projectStore(this.#projectId);
    const running = () => {
      const state = feed.getSnapshot();
      return (state.counts?.runningTickets ?? 0) + Number(state.router?.activity === "running");
    };
    let count = running();
    const release = feed.subscribe(() => {
      const next = running();
      if (next < count) this.refresh();
      count = next;
    });
    let last = Date.now();
    const returned = () => {
      if (!document.hidden && Date.now() - last > 5000) {
        last = Date.now();
        this.refresh();
      }
    };
    window.addEventListener("focus", returned, { signal });
    document.addEventListener("visibilitychange", returned, { signal });
    signal.addEventListener(
      "abort",
      () => {
        release();
        this.#request?.abort();
      },
      { once: true },
    );
    this.#load();
  }
}
const changes = new StoreCache<WorkspaceChanges>(8);
export function useWorkspace(projectId: ProjectId, active: boolean) {
  const projects = useProjects();
  const project = projects.projects.find((item) => item.id === projectId);
  const store = changes.get(
    `${projectId}/${project?.workspaceRevision}`,
    () => new WorkspaceChanges(projectId),
  );
  const state = useShared(store, active && !!project?.workspaces.length);
  return { project, projects, ...state, refresh: store.refresh };
}

export type RevealRequest = FileRef & { projectId: ProjectId; directory?: boolean };
const reveals = new Set<(request: RevealRequest) => void>();
export function revealFile(request: RevealRequest) {
  for (const handle of reveals) handle(request);
}
export function onReveal(handle: (request: RevealRequest) => void) {
  reveals.add(handle);
  return () => {
    reveals.delete(handle);
  };
}
