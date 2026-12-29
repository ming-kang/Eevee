import type {
  ListProjectsResponse,
  ProjectActivitySummary,
  ProjectId,
  ProjectState,
} from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import { client } from "../lib/client.ts";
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
  constructor(api: Pick<EeveeClient, "listProjects" | "streamProjectSummaries">) {
    super({ projects: [], unreadable: [], summaries: {}, loading: true });
    this.#api = api;
  }

  refresh = async () => {
    if (!this.retained) return;
    this.#request?.abort();
    const request = new AbortController();
    this.#request = request;
    this.patch({ loading: true, error: undefined });
    try {
      const data = await this.#api.listProjects(request.signal);
      if (!request.signal.aborted) this.patch({ ...data, loading: false });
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
        const { summaries, projects } = this.getSnapshot();
        switch (event.type) {
          case "snapshot":
            this.patch({ summaries: event.summaries, streamError: undefined });
            if (connected) void this.refresh();
            connected = true;
            break;
          case "summary":
            this.patch({ summaries: { ...summaries, [event.projectId]: event.summary } });
            if (!summaries[event.projectId] && !projects.some((p) => p.id === event.projectId))
              void this.refresh();
            break;
          case "updated":
            void this.refresh();
            break;
          case "removed": {
            const remaining = { ...summaries };
            delete remaining[event.projectId];
            this.patch({
              summaries: remaining,
              projects: projects.filter((p) => p.id !== event.projectId),
            });
            break;
          }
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
