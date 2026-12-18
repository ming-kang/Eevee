import type { ProjectHandle } from "@eevee/core";
import type { ProjectActivitySummary, ProjectChange, ProjectState } from "@eevee/protocol";

export type ProjectActivityEvent =
  | {
      readonly type: "summary";
      readonly projectId: string;
      readonly summary: ProjectActivitySummary;
    }
  | { readonly type: "removed"; readonly projectId: string };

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
  readonly #channels = new Map<string, Channel>();
  #closed = false;

  attach(
    projectId: string,
    source: Pick<ProjectHandle, "snapshot" | "subscribeEvents">,
    onState: (state: ProjectState) => void,
  ): void {
    if (this.#closed || this.#channels.has(projectId)) return;
    const listeners = new Set<FrameListener>();
    let seq = -1;
    const apply = (state: ProjectState) => {
      if (this.#channels.get(projectId) !== channel || state.seq <= seq) return false;
      seq = state.seq;
      onState(state);
      return true;
    };
    const stop = source.subscribeEvents({
      change: (change, state) => {
        if (apply(state)) notify(listeners, { type: "change", change });
      },
    });
    const channel = { stop, listeners };
    this.#channels.set(projectId, channel);
    void source
      .snapshot()
      .then(apply)
      .catch(() => {
        if (this.#channels.get(projectId) === channel) this.detach(projectId, "reset");
      });
  }

  detach(projectId: string, reason?: "removed" | "reset"): void {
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

  subscribeProject(projectId: string, listener: FrameListener): () => void {
    const channel = this.#channels.get(projectId);
    if (!channel) return () => {};
    channel.listeners.add(listener);
    return () => channel.listeners.delete(listener);
  }
}
