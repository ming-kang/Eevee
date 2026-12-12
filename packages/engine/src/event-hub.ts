import type { ProjectHandle } from "@eevee/core";
import {
  applyEvent,
  type EeveeEvent,
  type MemoryPulse,
  type ProjectId,
  type ProjectState,
  type RouterSummary,
  stateWithoutRouter,
} from "@eevee/protocol";

export const HUB_BUFFER_EVENTS = 2_000;
export const HUB_BUFFER_MS = 10 * 60 * 1000;
/** Memory frames are coalesced to at most one per interval per project. */
export const HUB_MEMORY_INTERVAL_MS = 1_000;

export type PoolStateEvent =
  | { readonly type: "state"; readonly projectId: string; readonly state: ProjectState }
  | { readonly type: "removed"; readonly projectId: string };

export type ProjectFrame =
  | { readonly type: "event"; readonly event: EeveeEvent }
  | { readonly type: "live"; readonly router: RouterSummary }
  // Like `live`, memory frames carry no seq and never enter the replay buffer.
  | { readonly type: "memory"; readonly memory: MemoryPulse }
  | { readonly type: "removed" };

type StateListener = (event: PoolStateEvent) => void;
type FrameListener = (frame: ProjectFrame) => void;
type EventSource = Pick<ProjectHandle, "snapshot" | "subscribeEvents"> &
  Partial<Pick<ProjectHandle, "subscribeMemory" | "memoryPulse">> & {
    readonly eventSeq: number;
  };

export type EventHubOptions = {
  readonly verifyEvery?: number;
  readonly onMismatch?: (projectId: string, seq: number) => void;
  readonly now?: () => number;
  readonly memoryIntervalMs?: number;
};

type Buffered = { readonly event: EeveeEvent; readonly receivedAt: number };

class ProjectChannel {
  readonly source: EventSource;
  readonly buffer: Buffered[] = [];
  readonly listeners = new Set<FrameListener>();
  pending: EeveeEvent[] | undefined = [];
  router: RouterSummary | undefined;
  memory: MemoryPulse | undefined;
  memorySentAt = Number.NEGATIVE_INFINITY;
  memoryTimer: ReturnType<typeof setTimeout> | undefined;
  stop: () => void = () => {};
  stopMemory: () => void = () => {};
  sinceVerify = 0;

  constructor(source: EventSource) {
    this.source = source;
  }
}

function emptyProjectState(projectId: ProjectId): ProjectState {
  return { projectId, seq: 0, router: { activity: "idle" }, today: [], tickets: [], inbox: [] };
}

function signature(state: ProjectState): string {
  return JSON.stringify(stateWithoutRouter(state));
}

export class EventHub {
  readonly #isLive: (projectId: string) => boolean;
  readonly #options: EventHubOptions;
  readonly #listeners = new Set<StateListener>();
  readonly #cache = new Map<string, { readonly state: ProjectState; readonly signature: string }>();
  readonly #channels = new Map<string, ProjectChannel>();
  #closed = false;

  constructor(isLive: (projectId: string) => boolean, options: EventHubOptions = {}) {
    this.#isLive = isLive;
    this.#options = options;
  }

  subscribe(listener: StateListener): () => void {
    if (this.#closed) return () => {};
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  get(projectId: string): ProjectState | undefined {
    return this.#cache.get(projectId)?.state;
  }

  record(projectId: string, state: ProjectState): void {
    if (this.#closed || !this.#isLive(projectId)) return;
    const current = this.#cache.get(projectId)?.state;
    if (current !== undefined && current.seq > state.seq) return;
    this.#store(projectId, state);
  }

  created(projectId: ProjectId): void {
    this.record(projectId, emptyProjectState(projectId));
  }

  attach(projectId: string, source: EventSource): void {
    if (this.#closed || this.#channels.has(projectId)) return;
    const channel = new ProjectChannel(source);
    this.#channels.set(projectId, channel);
    channel.stop = source.subscribeEvents({
      event: (event) => this.#onEvent(projectId, channel, event),
      live: (router) => this.#onLive(projectId, channel, router),
    });
    if (source.subscribeMemory !== undefined) {
      channel.memory = source.memoryPulse?.();
      channel.stopMemory = source.subscribeMemory((pulse) =>
        this.#onMemory(projectId, channel, pulse),
      );
    }
    void source
      .snapshot()
      .then((state) => this.#prime(projectId, channel, state))
      .catch(() => {
        channel.pending = undefined;
      });
  }

  detach(projectId: string): void {
    const channel = this.#channels.get(projectId);
    if (channel === undefined) return;
    channel.stop();
    channel.stopMemory();
    if (channel.memoryTimer !== undefined) clearTimeout(channel.memoryTimer);
    channel.memoryTimer = undefined;
    this.#channels.delete(projectId);
  }

  remove(projectId: string): void {
    const channel = this.#channels.get(projectId);
    this.detach(projectId);
    this.#cache.delete(projectId);
    for (const listener of [...(channel?.listeners ?? [])]) {
      try {
        listener({ type: "removed" });
      } catch {}
    }
    this.#emit({ type: "removed", projectId });
  }

  close(): void {
    this.#closed = true;
    for (const projectId of [...this.#channels.keys()]) this.detach(projectId);
    this.#listeners.clear();
    this.#cache.clear();
  }

  subscribeProject(projectId: string, listener: FrameListener): () => void {
    const channel = this.#channels.get(projectId);
    if (channel === undefined) return () => {};
    channel.listeners.add(listener);
    return () => {
      channel.listeners.delete(listener);
    };
  }

  /** The newest memory pulse, for a client that has just (re)connected. */
  memory(projectId: string): MemoryPulse | undefined {
    return this.#channels.get(projectId)?.memory;
  }

  replay(projectId: string, after: number): EeveeEvent[] | undefined {
    const channel = this.#channels.get(projectId);
    if (channel === undefined) return undefined;
    this.#trim(channel);
    const latest = channel.source.eventSeq;
    if (after > latest) return undefined;
    if (after === latest) return [];
    const first = channel.buffer[0]?.event.seq;
    if (first === undefined || first > after + 1) return undefined;
    return channel.buffer.filter((item) => item.event.seq > after).map((item) => item.event);
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  #trim(channel: ProjectChannel): void {
    const cutoff = this.#now() - HUB_BUFFER_MS;
    let drop = Math.max(0, channel.buffer.length - HUB_BUFFER_EVENTS);
    while (drop < channel.buffer.length && (channel.buffer[drop]?.receivedAt ?? 0) < cutoff) {
      drop++;
    }
    if (drop > 0) channel.buffer.splice(0, drop);
  }

  #prime(projectId: string, channel: ProjectChannel, snapshot: ProjectState): void {
    if (this.#channels.get(projectId) !== channel) return;
    let state = snapshot;
    for (const event of channel.pending ?? []) {
      if (event.seq > state.seq) state = applyEvent(state, event);
    }
    channel.pending = undefined;
    if (channel.router !== undefined) state = { ...state, router: channel.router };
    this.record(projectId, state);
  }

  #onEvent(projectId: string, channel: ProjectChannel, event: EeveeEvent): void {
    channel.buffer.push({ event, receivedAt: this.#now() });
    this.#trim(channel);
    if (channel.pending !== undefined) {
      channel.pending.push(event);
    } else {
      const current = this.#cache.get(projectId)?.state;
      if (current !== undefined && event.seq > current.seq) {
        this.#store(projectId, applyEvent(current, event));
        this.#maybeVerify(projectId, channel);
      }
    }
    for (const listener of [...channel.listeners]) {
      try {
        listener({ type: "event", event });
      } catch {}
    }
  }

  #onLive(projectId: string, channel: ProjectChannel, router: RouterSummary): void {
    channel.router = router;
    const current = this.#cache.get(projectId)?.state;
    if (channel.pending === undefined && current !== undefined) {
      this.#store(projectId, { ...current, router });
    }
    for (const listener of [...channel.listeners]) {
      try {
        listener({ type: "live", router });
      } catch {}
    }
  }

  #onMemory(projectId: string, channel: ProjectChannel, memory: MemoryPulse): void {
    if (this.#channels.get(projectId) !== channel) return;
    channel.memory = memory;
    if (channel.memoryTimer !== undefined) return;
    const interval = this.#options.memoryIntervalMs ?? HUB_MEMORY_INTERVAL_MS;
    const wait = channel.memorySentAt + interval - this.#now();
    if (wait <= 0) {
      this.#sendMemory(channel);
      return;
    }
    channel.memoryTimer = setTimeout(() => {
      channel.memoryTimer = undefined;
      if (this.#channels.get(projectId) === channel) this.#sendMemory(channel);
    }, wait);
    channel.memoryTimer.unref?.();
  }

  #sendMemory(channel: ProjectChannel): void {
    const memory = channel.memory;
    if (memory === undefined) return;
    channel.memorySentAt = this.#now();
    for (const listener of [...channel.listeners]) {
      try {
        listener({ type: "memory", memory });
      } catch {}
    }
  }

  #maybeVerify(projectId: string, channel: ProjectChannel): void {
    const every = this.#options.verifyEvery;
    if (every === undefined || every <= 0) return;
    channel.sinceVerify += 1;
    if (channel.sinceVerify < every) return;
    channel.sinceVerify = 0;
    const folded = this.#cache.get(projectId)?.state;
    if (folded === undefined) return;
    void channel.source
      .snapshot()
      .then((fresh) => {
        if (fresh.seq !== folded.seq) return;
        if (signature(fresh) !== signature(folded)) {
          this.#options.onMismatch?.(projectId, fresh.seq);
          this.#store(projectId, fresh);
        }
      })
      .catch(() => undefined);
  }

  #store(projectId: string, state: ProjectState): void {
    if (this.#closed || !this.#isLive(projectId)) return;
    const next = signature(state);
    const existing = this.#cache.get(projectId);
    if (existing !== undefined && existing.signature === next && existing.state.seq === state.seq) {
      return;
    }
    this.#cache.set(projectId, { state, signature: next });
    this.#emit({ type: "state", projectId, state });
  }

  #emit(event: PoolStateEvent): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {}
    }
  }
}
