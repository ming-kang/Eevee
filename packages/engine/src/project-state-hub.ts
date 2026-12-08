import type { ProjectHandle } from "@eevee/core";
import type { ProjectId, ProjectState } from "@eevee/protocol";

export type PoolStateEvent =
  | { readonly type: "state"; readonly projectId: string; readonly state: ProjectState }
  | { readonly type: "removed"; readonly projectId: string };

type StateListener = (event: PoolStateEvent) => void;
type StateSource = Pick<ProjectHandle, "subscribeState">;

function emptyProjectState(projectId: ProjectId): ProjectState {
  return {
    projectId,
    version: 0,
    router: { activity: "idle" },
    notes: [],
    tickets: [],
    workers: [],
    inbox: [],
  };
}

function projectStateSignature(state: ProjectState): string {
  return JSON.stringify({
    projectId: state.projectId,
    router: state.router,
    notes: state.notes,
    tickets: state.tickets,
    workers: state.workers,
    inbox: state.inbox,
  });
}

export class ProjectStateHub {
  readonly #isLive: (projectId: string) => boolean;
  readonly #listeners = new Set<StateListener>();
  readonly #cache = new Map<string, { readonly state: ProjectState; readonly signature: string }>();
  readonly #sources = new Map<string, StateSource>();
  readonly #feeds = new Map<string, () => void>();
  #closed = false;

  constructor(isLive: (projectId: string) => boolean) {
    this.#isLive = isLive;
  }

  subscribe(listener: StateListener): () => void {
    if (this.#closed) return () => {};
    this.#listeners.add(listener);
    if (this.#listeners.size === 1) {
      for (const [projectId, source] of this.#sources) this.#startFeed(projectId, source);
    }
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) this.#stopFeeds();
    };
  }

  get(projectId: string): ProjectState | undefined {
    return this.#cache.get(projectId)?.state;
  }

  record(projectId: string, state: ProjectState): void {
    if (this.#closed || !this.#isLive(projectId)) return;
    const existing = this.#cache.get(projectId);
    if (existing?.state === state) return;
    const signature = projectStateSignature(state);
    if (existing?.signature === signature) return;
    this.#cache.set(projectId, { state, signature });
    this.#emit({ type: "state", projectId, state });
  }

  created(projectId: ProjectId): void {
    this.record(projectId, emptyProjectState(projectId));
  }

  attach(projectId: string, source: StateSource): void {
    if (this.#closed) return;
    this.#sources.set(projectId, source);
    if (this.#listeners.size > 0) this.#startFeed(projectId, source);
  }

  detach(projectId: string): void {
    this.#feeds.get(projectId)?.();
    this.#feeds.delete(projectId);
    this.#sources.delete(projectId);
  }

  remove(projectId: string): void {
    this.detach(projectId);
    this.#cache.delete(projectId);
    this.#emit({ type: "removed", projectId });
  }

  close(): void {
    this.#closed = true;
    this.#stopFeeds();
    this.#sources.clear();
    this.#listeners.clear();
    this.#cache.clear();
  }

  #startFeed(projectId: string, source: StateSource): void {
    if (this.#feeds.has(projectId)) return;
    let primed = false;
    const stop = source.subscribeState((state) => {
      if (primed) this.record(projectId, state);
    });
    primed = true;
    this.#feeds.set(projectId, stop);
  }

  #stopFeeds(): void {
    for (const stop of this.#feeds.values()) stop();
    this.#feeds.clear();
  }

  #emit(event: PoolStateEvent): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {}
    }
  }
}
