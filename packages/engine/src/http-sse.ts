import type { IncomingMessage, ServerResponse } from "node:http";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  ConversationView,
  ConversationWatch,
  ConversationWindow,
} from "@earendil-works/pi-durable";
import type { ProjectHandle, TaskOwner } from "@eevee/core";
import type { BackgroundTaskId, ProjectId, TicketId, WorkerId } from "@eevee/protocol";
import type { Engine, LoginSseFrame, ProjectFrame } from "./engine.ts";
import type { StreamTaskQuery } from "./http-io.ts";

const SSE_KEEPALIVE_MS = 20_000;
const SSE_STALL_TIMEOUT_MS = 5_000;
const SSE_MAX_BUFFERED_FRAMES = 256;
const SSE_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
export const SSE_MAX_FRAME_BYTES = SSE_MAX_BUFFERED_BYTES;
const SNAPSHOT_TARGET_BYTES = SSE_MAX_FRAME_BYTES / 2;
const PROJECT_EVENTS_MAX_QUEUED = 2_000;

type SseStreamDeps = {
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
    projectId: ProjectId,
  ) => Promise<void>;
  readonly handleRouterStream: (
    req: IncomingMessage,
    res: ServerResponse,
    projectId: ProjectId,
    window: ConversationWindow | undefined,
  ) => Promise<void>;
  readonly handleWorkerStream: (
    req: IncomingMessage,
    res: ServerResponse,
    projectId: ProjectId,
    ticketId: TicketId,
    workerId: WorkerId,
    window: ConversationWindow | undefined,
  ) => Promise<void>;
  readonly handleTaskStream: (
    req: IncomingMessage,
    res: ServerResponse,
    projectId: ProjectId,
    owner: TaskOwner,
    taskId: BackgroundTaskId,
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
};

const END_CLOSED_FRAME: SseFrame = { event: "end", data: { reason: "closed" } };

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
  readonly #disposers = new AsyncDisposableStack();
  #opened = false;
  #ended = false;
  #bufferedBytes = 0;
  #keepalive: ReturnType<typeof setInterval> | undefined;
  #stall: ReturnType<typeof setTimeout> | undefined;
  #untrackCloser: () => void = () => {};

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

  get ended(): boolean {
    return this.#ended;
  }

  addDisposer(disposer: () => Promise<void> | void): void {
    this.#disposers.defer(disposer);
  }

  dispose(): Promise<void> {
    return this.#disposers.disposeAsync().catch(() => undefined);
  }

  async run(setup: (stream: SseStream) => Promise<void>): Promise<void> {
    try {
      await setup(this);
    } catch (error) {
      if (this.#opened) await this.finish();
      throw error;
    } finally {
      if (!this.#opened) await this.dispose();
    }
  }

  open(shutdownFrame: SseFrame = END_CLOSED_FRAME): boolean {
    if (this.#ended || this.#isClosing() || this.#res.destroyed || this.#req.socket.destroyed) {
      this.#buffered.length = 0;
      return false;
    }
    this.#opened = true;
    openSseHeaders(this.#res);
    this.#keepalive = setInterval(() => this.#write(": keepalive\n\n"), SSE_KEEPALIVE_MS);
    this.#keepalive.unref();
    this.#untrackCloser = this.#trackCloser(() => this.finish(shutdownFrame));
    this.#res.on("close", () => {
      void this.finish();
    });
    for (const frame of this.#buffered) {
      if (this.#ended) break;
      this.#emit(frame.text, frame.terminal);
    }
    this.#buffered.length = 0;
    this.#bufferedBytes = 0;
    return !this.#ended;
  }

  send(event: string, data: unknown, id?: string | number, terminal = false): void {
    if (this.#ended) return;
    const text = encodeSseEvent({
      event,
      data,
      ...(id === undefined ? {} : { id }),
    });
    const bytes = Buffer.byteLength(text);
    if (!this.#opened) {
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
    if (bytes > SSE_MAX_FRAME_BYTES) {
      void this.finish({
        event: "reset",
        data: { reason: "too_large", bytes, limit: SSE_MAX_FRAME_BYTES },
      });
      return;
    }
    this.#emit(text, terminal);
  }

  disconnect(): void {
    this.#res.destroy();
    if (this.#opened) void this.finish();
    else this.#ended = true;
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

  function runProjectStream(
    req: IncomingMessage,
    res: ServerResponse,
    projectId: ProjectId,
    setup: (stream: SseStream, project: ProjectHandle) => Promise<void>,
  ): Promise<void> {
    return new SseStream(req, res, deps).run(async (stream) => {
      const { handle, release } = await engine.acquireProject(projectId);
      stream.addDisposer(release);
      await setup(stream, handle);
    });
  }

  function handleLoginStream(
    req: IncomingMessage,
    res: ServerResponse,
    providerId: string,
    sessionId: string,
    subscribe = (onFrame: (frame: LoginSseFrame) => void) =>
      engine.providers.subscribeLogin(providerId, sessionId, onFrame),
  ): void {
    const stream = new SseStream(req, res, deps);
    stream.addDisposer(
      subscribe(({ event, data }) =>
        stream.send(event, data, undefined, event === "complete" || event === "error"),
      ),
    );
    if (
      !stream.open({
        event: "error",
        data: { code: "engine_closed", message: "Engine is closing" },
      })
    ) {
      void stream.dispose();
    }
  }

  async function handleProjectSummariesStream(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    await new SseStream(req, res, deps).run(async (stream) => {
      const summaries = engine.snapshotAllSummaries();
      if (!stream.open()) return;
      stream.send("snapshot", { summaries });
      if (stream.ended) return;
      stream.addDisposer(
        engine.subscribeActivity((event) => {
          if (stream.ended) return;
          if (event.type === "summary") {
            stream.send("summary", { projectId: event.projectId, summary: event.summary });
          } else {
            stream.send("removed", { projectId: event.projectId });
          }
        }),
      );
    });
  }

  function handleProjectEventsStream(
    req: IncomingMessage,
    res: ServerResponse,
    projectId: ProjectId,
  ): Promise<void> {
    return runProjectStream(req, res, projectId, async (stream, project) => {
      const queued: ProjectFrame[] = [];
      let ready = false;
      let lastSeq = 0;

      const deliver = (frame: ProjectFrame) => {
        if (stream.ended) return;
        if (frame.type === "reset") {
          void stream.finish({ event: "reset", data: { reason: "restart" } });
          return;
        }
        if (frame.type === "removed") {
          void stream.finish({ event: "removed", data: { projectId } });
          return;
        }
        if (frame.change.seq <= lastSeq) return;
        if (frame.change.previousSeq !== lastSeq) {
          void stream.finish({ event: "reset", data: { reason: "gap" } });
          return;
        }
        lastSeq = frame.change.seq;
        stream.send("change", frame.change, lastSeq);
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

      const snapshot = await project.snapshot(BACKGROUND_CONTEXT);
      if (!stream.open()) return;
      lastSeq = snapshot.seq;
      stream.send("snapshot", { seq: snapshot.seq, state: snapshot }, snapshot.seq);
      ready = true;
      for (const frame of queued) deliver(frame);
      queued.length = 0;
    });
  }

  function handleWatchStream(
    req: IncomingMessage,
    res: ServerResponse,
    projectId: ProjectId,
    window: ConversationWindow | undefined,
    openWatch: (project: ProjectHandle, window?: ConversationWindow) => Promise<ConversationWatch>,
  ): Promise<void> {
    return runProjectStream(req, res, projectId, async (stream, project) => {
      const blobs = engine.projects.conversationBlobs(projectId);
      let watch = await openWatch(project, window);
      stream.addDisposer(async () => {
        await watch.stop();
      });

      let view = blobs.project(watch.value);
      if (snapshotBytes(view) > SSE_MAX_FRAME_BYTES && view.entries.length > 1) {
        const min = entriesWithinBudget(view, SNAPSHOT_TARGET_BYTES);
        const oversized = watch;
        watch = await openWatch(project, { min, max: min * 2 });
        await oversized.stop().catch(() => undefined);
        view = blobs.project(watch.value);
      }

      if (!stream.open()) return;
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
        if (!stream.ended) {
          void stream.finish(conversationEndFrame(watchEnd, isClosing()));
        }
      });
    });
  }

  function handleTaskStream(
    req: IncomingMessage,
    res: ServerResponse,
    projectId: ProjectId,
    owner: TaskOwner,
    taskId: BackgroundTaskId,
    query: StreamTaskQuery,
  ): Promise<void> {
    return runProjectStream(req, res, projectId, async (stream, project) => {
      const taskStream = await project.backgroundTasks.subscribeStream(owner, taskId, query);
      stream.addDisposer(() => taskStream.close());

      if (!stream.open()) return;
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
    handleRouterStream: (req, res, projectId, window) =>
      handleWatchStream(req, res, projectId, window, (project, scope) =>
        project.router.watch(BACKGROUND_CONTEXT, scope),
      ),
    handleWorkerStream: (req, res, projectId, ticketId, workerId, window) =>
      handleWatchStream(req, res, projectId, window, (project, scope) =>
        project.tickets.watch(ticketId, workerId, BACKGROUND_CONTEXT, scope),
      ),
    handleTaskStream,
    handleLoginStream,
  };
}
