import type { ProjectHandle } from "@eevee/core";
import type { ProjectChange, ProjectState } from "@eevee/protocol";

export type PoolStateEvent =
  | { readonly type: "state"; readonly projectId: string; readonly state: ProjectState }
  | { readonly type: "removed"; readonly projectId: string };

export type ProjectFrame =
  | { readonly type: "change"; readonly change: ProjectChange }
  | { readonly type: "removed" }
  | { readonly type: "reset" };

type StateListener = (event: PoolStateEvent) => void;
type FrameListener = (frame: ProjectFrame) => void;
type Channel = { stop: () => void; listeners: Set<FrameListener> };

function notify<T>(listeners: Set<(item: T) => void>, item: T): void {
  for (const listener of [...listeners]) {
    try {
      listener(item);
    } catch (error) {
      console.error(error);
    }
  }
}

export class EventHub {
  readonly #isLive: (projectId: string) => boolean;
  readonly #listeners = new Set<StateListener>();
  readonly #cache = new Map<string, ProjectState>();
  readonly #channels = new Map<string, Channel>();
  #closed = false;

  constructor(isLive: (projectId: string) => boolean) {
    this.#isLive = isLive;
  }

  subscribe(listener: StateListener): () => void {
    if (this.#closed) return () => {};
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get(projectId: string): ProjectState | undefined {
    return this.#cache.get(projectId);
  }

  record(projectId: string, state: ProjectState): void {
    if (this.#closed || !this.#isLive(projectId)) return;
    if ((this.#cache.get(projectId)?.seq ?? -1) >= state.seq) return;
    this.#cache.set(projectId, state);
    notify(this.#listeners, { type: "state", projectId, state });
  }

  created(projectId: string): void {
    this.record(projectId, {
      projectId,
      seq: 0,
      router: { activity: "idle" },
      counts: {
        runningTickets: 0,
        totalTickets: 0,
        pendingQuestions: 0,
        totalQuestions: 0,
        failedTickets: 0,
      },
      today: [],
      tickets: [],
      questions: [],
    });
  }

  attach(projectId: string, source: Pick<ProjectHandle, "snapshot" | "subscribeEvents">): void {
    if (this.#closed || this.#channels.has(projectId)) return;
    const listeners = new Set<FrameListener>();
    const stop = source.subscribeEvents({
      change: (change, state) => {
        if (this.#channels.get(projectId) !== channel) return;
        this.record(projectId, state);
        notify(listeners, { type: "change", change });
      },
    });
    const channel = { stop, listeners };
    this.#channels.set(projectId, channel);
    this.#cache.delete(projectId);
    void source
      .snapshot()
      .then((state) => {
        if (this.#channels.get(projectId) === channel) this.record(projectId, state);
      })
      .catch(() => {
        if (this.#channels.get(projectId) === channel) this.detach(projectId, "reset");
      });
  }

  detach(projectId: string, reason?: "removed" | "reset"): void {
    const channel = this.#channels.get(projectId);
    this.#cache.delete(projectId);
    if (!channel) return;
    channel.stop();
    this.#channels.delete(projectId);
    if (reason) notify(channel.listeners, { type: reason });
  }

  remove(projectId: string): void {
    this.detach(projectId, "removed");
    notify(this.#listeners, { type: "removed", projectId });
  }

  close(): void {
    this.#closed = true;
    for (const projectId of [...this.#channels.keys()]) this.detach(projectId);
    this.#listeners.clear();
    this.#cache.clear();
  }

  subscribeProject(projectId: string, listener: FrameListener): () => void {
    const channel = this.#channels.get(projectId);
    if (!channel) return () => {};
    channel.listeners.add(listener);
    return () => channel.listeners.delete(listener);
  }
}
