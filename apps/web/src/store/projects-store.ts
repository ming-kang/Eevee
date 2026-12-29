import type {
  ListProjectsResponse,
  ProjectActivitySummary,
  ProjectId,
  ProjectState,
  ProjectSummary,
} from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import { client } from "../lib/client.ts";
import { notifyProjectRemoved } from "./project-removal.ts";
import {
  type Activity,
  followStream,
  type Listener,
  SharedStore,
  StoreCache,
  type StreamStatus,
  useShared,
} from "./shared.ts";

export type ProjectsSnapshot = ListProjectsResponse & {
  loading: boolean;
  error?: unknown;
  summaries: Record<string, ProjectActivitySummary>;
  streamError?: unknown;
};

export class ProjectsStore extends SharedStore<ProjectsSnapshot> {
  #api: Pick<EeveeClient, "listProjects" | "streamProjectSummaries">;
  #request?: AbortController;
  #removed = new Set<ProjectId>();
  constructor(api: Pick<EeveeClient, "listProjects" | "streamProjectSummaries">) {
    super({ projects: [], unreadable: [], summaries: {}, loading: true });
    this.#api = api;
  }

  forget(projectId: ProjectId) {
    if (this.#removed.has(projectId)) return;
    this.#removed.add(projectId);
    const { projects, unreadable, summaries } = this.getSnapshot();
    const remaining = { ...summaries };
    delete remaining[projectId];
    this.patch({
      projects: projects.filter((item) => item.id !== projectId),
      unreadable: unreadable.filter((id) => id !== projectId),
      summaries: remaining,
    });
    notifyProjectRemoved(projectId);
  }

  created(project: ProjectSummary) {
    if (this.#removed.has(project.id)) return false;
    this.#request?.abort();
    const { projects } = this.getSnapshot();
    if (!projects.some((item) => item.id === project.id))
      this.patch({ projects: [project, ...projects] });
    void this.refresh();
    return true;
  }

  refresh = async () => {
    if (!this.retained) return;
    this.#request?.abort();
    const request = new AbortController();
    this.#request = request;
    this.patch({ loading: true, error: undefined });
    try {
      const data = await this.#api.listProjects(request.signal);
      if (!request.signal.aborted)
        this.patch({
          projects: data.projects.filter((item) => !this.#removed.has(item.id)),
          unreadable: data.unreadable.filter((id) => !this.#removed.has(id)),
          loading: false,
        });
    } catch (error) {
      if (!request.signal.aborted) this.patch({ error, loading: false });
    }
  };

  protected start(signal: AbortSignal) {
    signal.addEventListener("abort", () => this.#request?.abort(), { once: true });
    void this.refresh();
    let connected = false;
    void followStream(
      signal,
      () => this.#api.streamProjectSummaries({ signal }),
      (event) => {
        if ("projectId" in event && this.#removed.has(event.projectId)) return;
        const { summaries, projects } = this.getSnapshot();
        switch (event.type) {
          case "snapshot": {
            const retained = { ...event.summaries };
            for (const id of this.#removed) delete retained[id];
            this.patch({ summaries: retained, streamError: undefined });
            if (connected) void this.refresh();
            connected = true;
            break;
          }
          case "summary":
            this.patch({ summaries: { ...summaries, [event.projectId]: event.summary } });
            if (!summaries[event.projectId] && !projects.some((p) => p.id === event.projectId))
              void this.refresh();
            break;
          case "updated":
            void this.refresh();
            break;
          case "removed":
            this.forget(event.projectId);
            break;
          case "end":
            throw new Error(event.message ?? event.reason);
        }
      },
      (streamError) => this.patch({ streamError }),
    );
  }
}

export type ProjectSnapshot = Partial<ProjectState> &
  Pick<ProjectState, "tickets" | "questions"> &
  StreamStatus & {
    reconnects: number;
    removed?: boolean;
  };

export class ProjectStore extends SharedStore<ProjectSnapshot> {
  #id: ProjectId;
  #api: Pick<EeveeClient, "streamProjectEvents">;
  constructor(projectId: ProjectId, api: Pick<EeveeClient, "streamProjectEvents">, grace = 0) {
    super({ projectId, tickets: [], questions: [], connection: "closed", reconnects: 0 }, grace);
    this.#id = projectId;
    this.#api = api;
  }

  protected start(signal: AbortSignal) {
    this.patch({ connection: "connecting", error: undefined });
    signal.addEventListener("abort", () => this.patch({ connection: "closed" }), { once: true });
    void followStream(
      signal,
      () => this.#api.streamProjectEvents(this.#id, { signal }),
      (event, first) => {
        if (event.type === "removed") {
          this.patch({
            connection: "closed",
            removed: true,
            tickets: [],
            questions: [],
            counts: undefined,
          });
          return "done";
        }
        if (event.type === "end") throw new Error(event.message ?? event.reason);
        const { seq, reconnects } = this.getSnapshot();
        this.patch({
          ...event.state,
          history: event.state.history,
          revisions: event.state.revisions,
          connection: "open",
          error: undefined,
          removed: false,
          reconnects: reconnects + Number(first && seq !== undefined),
        });
      },
      (error) => this.patch({ connection: "error", error }),
    );
  }
}

const projects = new ProjectsStore(client);
export function forgetProject(projectId: ProjectId) {
  projects.forget(projectId);
}
export function projectCreated(project: ProjectSummary) {
  return projects.created(project);
}
const feeds = new StoreCache<ProjectStore>(12);
export function projectStore(projectId: ProjectId) {
  return feeds.get(projectId, () => new ProjectStore(projectId, client, 2000));
}
export function useProjects() {
  return { ...useShared(projects), refresh: projects.refresh };
}
export function subscribeProject(projectId: ProjectId, listener: Listener) {
  return projectStore(projectId).subscribe(listener);
}
export function retainProjectStream(projectId: ProjectId) {
  return subscribeProject(projectId, () => {});
}
export function useProjectSnapshot(projectId: ProjectId, { active }: Activity = {}) {
  return useShared(projectStore(projectId), active);
}
export const useProject = useProjectSnapshot;
