import type { ProjectHandle } from "@eevee/core";
import type {
  ProjectActivitySummary,
  ProjectChange,
  ProjectId,
  ProjectState,
} from "@eevee/protocol";

export type ProjectActivityEvent =
  | {
      readonly type: "summary";
      readonly projectId: ProjectId;
      readonly summary: ProjectActivitySummary;
    }
  | { readonly type: "removed"; readonly projectId: ProjectId };

export type ProjectFrame =
  | { readonly type: "change"; readonly change: ProjectChange }
  | { readonly type: "removed" }
  | { readonly type: "reset" };

type FrameListener = (frame: ProjectFrame) => void;
type Channel = { stop: () => void; listeners: Set<FrameListener> };

export function notify<T>(listeners: Set<(item: T) => void>, item: T): void {
  for (const listener of [...listeners]) {
    try {
      listener(item);
    } catch (error) {
      console.error(error);
    }
  }
}

export class EventHub {
  readonly #channels = new Map<ProjectId, Channel>();
  readonly #onError: (projectId: ProjectId, error: unknown) => void;
  #closed = false;

  constructor(onError: (projectId: ProjectId, error: unknown) => void = console.error) {
    this.#onError = onError;
  }

  attach(
    projectId: ProjectId,
    source: Pick<ProjectHandle, "snapshot" | "subscribeEvents">,
    onState: (state: ProjectState) => void,
  ): void {
    if (this.#closed || this.#channels.has(projectId)) return;
    const listeners = new Set<FrameListener>();
    let seq = -1;
    const apply = (state: ProjectState, change?: ProjectChange) => {
      if (this.#channels.get(projectId) !== channel || state.seq <= seq) return;
      seq = state.seq;
      if (change) notify(listeners, { type: "change", change });
      if (this.#channels.get(projectId) !== channel || seq !== state.seq) return;
      try {
        onState(state);
      } catch (error) {
        this.#onError(projectId, error);
      }
    };
    const stop = source.subscribeEvents({ change: (change, state) => apply(state, change) });
    const channel = { stop, listeners };
    this.#channels.set(projectId, channel);
    void source.snapshot().then(apply, (error) => {
      if (this.#channels.get(projectId) !== channel) return;
      this.detach(projectId, "reset");
      this.#onError(projectId, error);
    });
  }

  detach(projectId: ProjectId, reason?: "removed" | "reset"): void {
    const channel = this.#channels.get(projectId);
    if (!channel) return;
    channel.stop();
    this.#channels.delete(projectId);
    if (reason) notify(channel.listeners, { type: reason });
  }

  close(): void {
    this.#closed = true;
    for (const projectId of [...this.#channels.keys()]) this.detach(projectId);
  }

  subscribeProject(projectId: ProjectId, listener: FrameListener): () => void {
    const channel = this.#channels.get(projectId);
    if (!channel) return () => {};
    channel.listeners.add(listener);
    return () => channel.listeners.delete(listener);
  }
}
