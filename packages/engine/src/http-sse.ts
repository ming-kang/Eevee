import type { IncomingMessage, ServerResponse } from "node:http";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import type {
  ConversationView,
  ConversationWatch,
  ConversationWindow,
} from "@earendil-works/pi-durable";
import { deriveProjectActivitySummary, type TaskOwner } from "@eevee/core";
import type { ProjectState } from "@eevee/protocol";
import type { Engine, LoginSseFrame, PoolStateEvent, ProjectFrame } from "./engine.ts";
import type { StreamTaskQuery } from "./http-io.ts";

const SSE_KEEPALIVE_MS = 20_000;
const SSE_STALL_TIMEOUT_MS = 5_000;
const SSE_MAX_BUFFERED_FRAMES = 256;
const SSE_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
export const SSE_MAX_FRAME_BYTES = SSE_MAX_BUFFERED_BYTES;
const SNAPSHOT_TARGET_BYTES = SSE_MAX_FRAME_BYTES / 2;
const PROJECT_EVENTS_MAX_QUEUED = 2_000;

export type SseStreamDeps = {
  readonly engine: Engine;
  readonly isClosing: () => boolean;
  readonly trackCloser: (closer: () => Promise<void>) => () => void;
};

export type SseStreamHandlers = {
  readonly handleProjectSummariesStream: (
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<void>;
  readonly handleProjectEventsStream: (
    req: IncomingMessage,
    res: ServerResponse,
    projectId: string,
    after: number | undefined,
  ) => Promise<void>;
  readonly handleRouterStream: (
    req: IncomingMessage,
    res: ServerResponse,
    projectId: string,
    window: ConversationWindow | undefined,
  ) => Promise<void>;
  readonly handleTicketStream: (
    req: IncomingMessage,
    res: ServerResponse,
    projectId: string,
    ticketId: string,
    window: ConversationWindow | undefined,
  ) => Promise<void>;
  readonly handleTaskStream: (
    req: IncomingMessage,
    res: ServerResponse,
    projectId: string,
    owner: TaskOwner,
    taskId: string,
    query: StreamTaskQuery,
  ) => Promise<void>;
  readonly handleLoginStream: (
    req: IncomingMessage,
    res: ServerResponse,
    providerId: string,
    sessionId: string,
    subscribe?: (onFrame: (frame: LoginSseFrame) => void) => () => void,
  ) => void;
};

type SseFrame = {
  readonly event: string;
  readonly data: unknown;
  readonly id?: string | number;
  readonly terminal?: boolean;
};

type SseOpenOptions = {
  readonly onServerClose?: () => SseFrame | undefined;
};

const summaryCache = new WeakMap<
  object,
  { readonly summary: ReturnType<typeof deriveProjectActivitySummary>; readonly signature: string }
>();

function cachedProjectSummary(state: Extract<PoolStateEvent, { type: "state" }>["state"]) {
  let cached = summaryCache.get(state);
  if (cached === undefined) {
    const summary = deriveProjectActivitySummary(state);
    cached = { summary, signature: JSON.stringify(summary) };
    summaryCache.set(state, cached);
  }
  return cached;
}

function encodeSseEvent({ event, data, id }: SseFrame): string {
  const prefix =
    id === undefined ? `event: ${event}\ndata: ` : `id: ${String(id)}\nevent: ${event}\ndata: `;
  return `${prefix}${JSON.stringify(data)}\n\n`;
}

function openSseHeaders(res: ServerResponse): void {
  res.setTimeout(0);
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
}

class SseStream {
  readonly #req: IncomingMessage;
  readonly #res: ServerResponse;
  readonly #isClosing: () => boolean;
  readonly #trackCloser: SseStreamDeps["trackCloser"];
  readonly #buffered: { text: string; terminal: boolean }[] = [];
  readonly #disposers: (() => Promise<void> | void)[] = [];
  #opened = false;
  #ready = false;
  #ended = false;
  #disposed = false;
  #bufferedBytes = 0;
  #keepalive: ReturnType<typeof setInterval> | undefined;
  #stall: ReturnType<typeof setTimeout> | undefined;
  #untrackCloser: () => void = () => {};
  #onServerClose: (() => SseFrame | undefined) | undefined;

  constructor(
    req: IncomingMessage,
    res: ServerResponse,
    deps: Pick<SseStreamDeps, "isClosing" | "trackCloser">,
  ) {
    this.#req = req;
    this.#res = res;
    this.#isClosing = deps.isClosing;
    this.#trackCloser = deps.trackCloser;
  }

  get opened(): boolean {
    return this.#opened;
  }

  get ended(): boolean {
    return this.#ended;
  }

  addDisposer(disposer: () => Promise<void> | void): void {
    if (this.#disposed) {
      void Promise.resolve(disposer()).catch(() => undefined);
      return;
    }
    this.#disposers.push(disposer);
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    const disposers = this.#disposers.splice(0).reverse();
    for (const run of disposers) {
      await Promise.resolve(run()).catch(() => undefined);
    }
  }

  async run(setup: (stream: SseStream) => Promise<void>): Promise<void> {
    try {
      await setup(this);
      if (!this.#opened) {
        await this.dispose();
      }
    } catch (error) {
      if (this.#opened) {
        await this.finish();
      } else {
        await this.dispose();
      }
      throw error;
    }
  }

  open(options: SseOpenOptions = {}): boolean {
    if (this.#ended || this.#isClosing() || this.#res.destroyed || this.#req.socket.destroyed) {
      this.#buffered.length = 0;
      return false;
    }
    this.#opened = true;
    this.#onServerClose = options.onServerClose;
    openSseHeaders(this.#res);
    this.#keepalive = setInterval(() => this.#write(": keepalive\n\n"), SSE_KEEPALIVE_MS);
    this.#keepalive.unref();
    this.#untrackCloser = this.#trackCloser(async () => {
      const frame = this.#ended ? undefined : this.#onServerClose?.();
      await this.finish(frame);
    });
    this.#res.on("close", () => {
      void this.finish();
    });
    return true;
  }

  flush(): void {
    if (!this.#opened || this.#ended) return;
    this.#ready = true;
    for (const frame of this.#buffered) {
      if (this.#ended) break;
      this.#emit(frame.text, frame.terminal);
    }
    this.#buffered.length = 0;
    this.#bufferedBytes = 0;
  }

  send(event: string, data: unknown, id?: string | number, terminal = false): void {
    if (this.#ended) return;
    const text = encodeSseEvent({
      event,
      data,
      ...(id === undefined ? {} : { id }),
    });
    const bytes = Buffer.byteLength(text);
    if (bytes > SSE_MAX_FRAME_BYTES) {
      if (!this.#opened) {
        this.disconnect();
        return;
      }
      this.#buffered.length = 0;
      void this.finish({
        event: "reset",
        data: { reason: "too_large", bytes, limit: SSE_MAX_FRAME_BYTES },
      });
      return;
    }
    if (!this.#ready) {
      if (
        this.#buffered.length >= SSE_MAX_BUFFERED_FRAMES ||
        this.#bufferedBytes + bytes > SSE_MAX_BUFFERED_BYTES
      ) {
        this.disconnect();
        return;
      }
      this.#bufferedBytes += bytes;
      this.#buffered.push({ text, terminal });
      return;
    }
    this.#emit(text, terminal);
  }

  disconnect(): void {
    this.#res.destroy();
    void this.finish();
  }

  async finish(terminalFrame?: SseFrame): Promise<void> {
    if (this.#ended) return;
    this.#ended = true;
    this.#untrackCloser();
    if (this.#keepalive !== undefined) {
      clearInterval(this.#keepalive);
      this.#keepalive = undefined;
    }
    this.#buffered.length = 0;
    this.#bufferedBytes = 0;
    this.#onDrain();
    this.#res.off("drain", this.#onDrain);
    if (terminalFrame !== undefined) {
      this.#write(encodeSseEvent(terminalFrame));
    }
    if (!this.#res.writableEnded && !this.#res.destroyed) {
      this.#res.end();
    }
    await this.dispose();
  }

  #emit(text: string, terminal: boolean): void {
    this.#write(text);
    if (terminal) {
      void this.finish();
    }
  }

  #onDrain = (): void => {
    if (this.#stall !== undefined) clearTimeout(this.#stall);
    this.#stall = undefined;
  };

  #write(text: string): void {
    if (this.#res.writableEnded || this.#res.destroyed) return;
    if (this.#res.writableLength + Buffer.byteLength(text) > SSE_MAX_BUFFERED_BYTES) {
      this.disconnect();
      return;
    }
    if (!this.#res.write(text) && !this.#ended && this.#stall === undefined) {
      this.#stall = setTimeout(() => this.disconnect(), SSE_STALL_TIMEOUT_MS);
      this.#stall.unref();
      this.#res.once("drain", this.#onDrain);
    }
  }
}

const END_CLOSED_FRAME: SseFrame = { event: "end", data: { reason: "closed" } };

function snapshotBytes(view: ConversationView): number {
  return Buffer.byteLength(JSON.stringify({ view }));
}

function entriesWithinBudget(view: ConversationView, budget: number): number {
  let used = snapshotBytes({ ...view, entries: [] });
  let count = 0;
  for (let index = view.entries.length - 1; index >= 0; index--) {
    used += Buffer.byteLength(JSON.stringify(view.entries[index])) + 1;
    if (used > budget) break;
    count += 1;
  }
  return Math.max(1, count);
}

function conversationEndFrame(
  watchEnd: Awaited<ConversationWatch["closed"]>,
  closing: boolean,
): SseFrame {
  if (closing) return END_CLOSED_FRAME;
  switch (watchEnd.kind) {
    case "ended":
      return { event: "end", data: { reason: "ended" } };
    case "aborted":
    case "stopped":
      return { event: "end", data: { reason: "aborted" } };
    case "failed":
    case "listener_error": {
      const message =
        watchEnd.error instanceof Error ? watchEnd.error.message : String(watchEnd.error);
      return {
        event: "end",
        data: { reason: "failed", ...(message ? { message } : {}) },
      };
    }
  }
}

export function createSseStreamHandlers(deps: SseStreamDeps): SseStreamHandlers {
  const { engine, isClosing } = deps;

  function streamBufferedSession<TEvent>(
    req: IncomingMessage,
    res: ServerResponse,
    subscribe: (onEvent: (event: TEvent) => void) => () => void,
    toFrame: (event: TEvent) => SseFrame,
    shutdownFrame: SseFrame,
  ): void {
    const stream = new SseStream(req, res, deps);
    stream.addDisposer(
      subscribe((event) => {
        const frame = toFrame(event);
        stream.send(frame.event, frame.data, frame.id, frame.terminal);
      }),
    );
    if (!stream.open({ onServerClose: () => shutdownFrame })) {
      void stream.dispose();
      return;
    }
    stream.flush();
  }

  function handleLoginStream(
    req: IncomingMessage,
    res: ServerResponse,
    providerId: string,
    sessionId: string,
    subscribe = (onFrame: (frame: LoginSseFrame) => void) =>
      engine.providers.subscribeLogin(providerId, sessionId, onFrame),
  ): void {
    streamBufferedSession<LoginSseFrame>(
      req,
      res,
      subscribe,
      (frame) => ({
        event: frame.event,
        data: frame.data,
        terminal: frame.event === "complete" || frame.event === "error",
      }),
      { event: "error", data: { code: "engine_closed", message: "Engine is closing" } },
    );
  }

  async function handleProjectSummariesStream(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    await new SseStream(req, res, deps).run(async (stream) => {
      const pending: PoolStateEvent[] = [];
      let snapshotReady = false;
      const sentSummaries = new Map<string, string>();

      const emitEvent = (event: PoolStateEvent) => {
        if (stream.ended) return;
        if (event.type === "state") {
          const { summary, signature } = cachedProjectSummary(event.state);
          if (sentSummaries.get(event.projectId) === signature) return;
          sentSummaries.set(event.projectId, signature);
          stream.send("summary", { projectId: event.projectId, summary });
        } else {
          if (!sentSummaries.has(event.projectId)) return;
          sentSummaries.delete(event.projectId);
          stream.send("removed", { projectId: event.projectId });
        }
      };

      stream.addDisposer(
        engine.subscribeStateEvents((event) => {
          if (stream.ended) return;
          if (!snapshotReady) {
            if (pending.length >= SSE_MAX_BUFFERED_FRAMES) {
              pending.length = 0;
              stream.disconnect();
              return;
            }
            pending.push(event);
            return;
          }
          emitEvent(event);
        }),
      );

      const shouldStop = () => isClosing() || res.destroyed || req.socket.destroyed;
      const summaries = await engine.snapshotAllSummaries(shouldStop);
      if (shouldStop() || !stream.open({ onServerClose: () => END_CLOSED_FRAME })) return;

      for (const [projectId, summary] of Object.entries(summaries)) {
        sentSummaries.set(projectId, JSON.stringify(summary));
      }
      stream.flush();
      stream.send("snapshot", { summaries });
      snapshotReady = true;
      for (const event of pending) {
        emitEvent(event);
      }
      pending.length = 0;
    });
  }

  async function handleProjectEventsStream(
    req: IncomingMessage,
    res: ServerResponse,
    projectId: string,
    after: number | undefined,
  ): Promise<void> {
    await new SseStream(req, res, deps).run(async (stream) => {
      await engine.openProject(projectId);
      const queued: ProjectFrame[] = [];
      let ready = false;
      let lastSeq = 0;

      const deliver = (frame: ProjectFrame) => {
        if (stream.ended) return;
        if (frame.type === "removed") {
          void stream.finish({ event: "removed", data: { projectId } });
          return;
        }
        if (frame.type === "live") {
          stream.send("live", { router: frame.router });
          return;
        }
        if (frame.type === "memory") {
          stream.send("memory", { memory: frame.memory });
          return;
        }
        if (frame.event.seq <= lastSeq) return;
        lastSeq = frame.event.seq;
        stream.send("event", frame.event, frame.event.seq);
      };

      stream.addDisposer(
        engine.subscribeProjectFrames(projectId, (frame) => {
          if (stream.ended) return;
          if (ready) {
            deliver(frame);
            return;
          }
          if (queued.length >= PROJECT_EVENTS_MAX_QUEUED) {
            queued.length = 0;
            stream.disconnect();
            return;
          }
          queued.push(frame);
        }),
      );

      const replay = after === undefined ? undefined : engine.replayProjectEvents(projectId, after);
      let snapshot: ProjectState | undefined;
      if (replay === undefined) {
        const handle = await engine.openProject(projectId);
        snapshot = await handle.snapshot(BACKGROUND_CONTEXT);
      }
      if (!stream.open({ onServerClose: () => END_CLOSED_FRAME })) return;
      stream.flush();

      if (snapshot !== undefined) {
        lastSeq = snapshot.seq;
        stream.send("snapshot", { seq: snapshot.seq, state: snapshot }, snapshot.seq);
      } else {
        lastSeq = after ?? 0;
        for (const event of replay ?? []) deliver({ type: "event", event });
        const router = engine.cachedProjectState(projectId)?.router;
        if (router !== undefined) deliver({ type: "live", router });
      }
      const memory = engine.projectMemoryPulse(projectId);
      if (memory !== undefined && !queued.some((frame) => frame.type === "memory")) {
        deliver({ type: "memory", memory });
      }
      ready = true;
      for (const frame of queued) deliver(frame);
      queued.length = 0;
    });
  }

  async function handleWatchStream(
    req: IncomingMessage,
    res: ServerResponse,
    projectId: string,
    openWatch: (context: Context, window?: ConversationWindow) => Promise<ConversationWatch>,
    window: ConversationWindow | undefined,
  ): Promise<void> {
    await new SseStream(req, res, deps).run(async (stream) => {
      let watchClosed = false;
      const watchAbort = new AbortController();
      const context = withAbortSignal(watchAbort.signal, BACKGROUND_CONTEXT);
      const blobs = engine.projects.conversationBlobs(projectId);
      let watch = await openWatch(context, window);
      stream.addDisposer(async () => {
        if (!watchClosed) {
          watchAbort.abort();
          await watch.stop().catch(() => undefined);
        }
      });

      let view = blobs.project(watch.value);
      if (snapshotBytes(view) > SSE_MAX_FRAME_BYTES && view.entries.length > 1) {
        const min = entriesWithinBudget(view, SNAPSHOT_TARGET_BYTES);
        const oversized = watch;
        watch = await openWatch(context, { min, max: min * 2 });
        await oversized.stop().catch(() => undefined);
        view = blobs.project(watch.value);
      }

      if (!stream.open({ onServerClose: () => END_CLOSED_FRAME })) return;

      stream.flush();
      const initialId = view.entries.at(-1)?.id ?? view.before;
      stream.send("snapshot", { view }, initialId);
      if (stream.ended) return;

      watch.start(async (call) => {
        if (stream.ended) return;
        if (call.kind === "value") {
          const entryId = call.value.entries.at(-1)?.id ?? call.value.before;
          stream.send("patch", { ops: blobs.project(call.ops), retired: call.retired }, entryId);
        } else {
          const message = call.error instanceof Error ? call.error.message : String(call.error);
          stream.send("failed", { message: message || "Conversation watch failed" });
        }
      });

      void watch.closed.then((watchEnd) => {
        watchClosed = true;
        if (!stream.ended) {
          void stream.finish(conversationEndFrame(watchEnd, isClosing()));
        }
      });
    });
  }

  function handleRouterStream(
    req: IncomingMessage,
    res: ServerResponse,
    projectId: string,
    window: ConversationWindow | undefined,
  ): Promise<void> {
    return handleWatchStream(
      req,
      res,
      projectId,
      (ctx, scope) => engine.projects.watchRouter(projectId, ctx, scope),
      window,
    );
  }

  function handleTicketStream(
    req: IncomingMessage,
    res: ServerResponse,
    projectId: string,
    ticketId: string,
    window: ConversationWindow | undefined,
  ): Promise<void> {
    return handleWatchStream(
      req,
      res,
      projectId,
      (ctx, scope) => engine.projects.watchTicket(projectId, ticketId, ctx, scope),
      window,
    );
  }

  async function handleTaskStream(
    req: IncomingMessage,
    res: ServerResponse,
    projectId: string,
    owner: TaskOwner,
    taskId: string,
    query: StreamTaskQuery,
  ): Promise<void> {
    await new SseStream(req, res, deps).run(async (stream) => {
      const taskStream = await engine.projects.subscribeTaskStream(projectId, owner, taskId, query);
      stream.addDisposer(() => taskStream.close());

      if (!stream.open({ onServerClose: () => END_CLOSED_FRAME })) return;

      stream.flush();
      stream.send("snapshot", taskStream.snapshot);
      if (stream.ended) return;

      if (taskStream.terminal) {
        await stream.finish({ event: "end", data: { reason: "terminal" } });
        return;
      }

      taskStream.start({
        onChunk: (chunk) => stream.send("chunk", chunk),
        onStatus: (task) => stream.send("status", { task }),
        onEnd: (reason, message) => {
          void stream.finish({
            event: "end",
            data: { reason, ...(message === undefined ? {} : { message }) },
          });
        },
      });
    });
  }

  return {
    handleProjectSummariesStream,
    handleProjectEventsStream,
    handleRouterStream,
    handleTicketStream,
    handleTaskStream,
    handleLoginStream,
  };
}
