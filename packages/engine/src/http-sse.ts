import type { IncomingMessage, ServerResponse } from "node:http";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { ConversationWatch, ConversationWindow } from "@earendil-works/pi-durable";
import { deriveProjectActivitySummary } from "@eevee/core";
import type { McpOAuthEvent } from "@eevee/protocol";
import type { Engine, LoginSseFrame, PoolStateEvent } from "./engine.ts";
import type { StreamTaskQuery } from "./http-io.ts";

const SSE_KEEPALIVE_MS = 20_000;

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
  readonly handleProjectStateStream: (
    req: IncomingMessage,
    res: ServerResponse,
    projectId: string,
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
    ticketId: string,
    taskId: string,
    query: StreamTaskQuery,
  ) => Promise<void>;
  readonly handleLoginStream: (
    req: IncomingMessage,
    res: ServerResponse,
    providerId: string,
    sessionId: string,
  ) => void;
  readonly handleMcpOAuthStream: (
    req: IncomingMessage,
    res: ServerResponse,
    serverName: string,
    sessionId: string,
    projectId?: string,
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

function writeSseEvent(
  res: ServerResponse,
  event: string,
  data: unknown,
  id?: string | number,
): void {
  if (res.writableEnded || res.destroyed) return;
  const lines: string[] = [];
  if (id !== undefined) lines.push(`id: ${String(id)}`);
  lines.push(`event: ${event}`);
  const payload = JSON.stringify(data);
  for (const line of payload.split("\n")) {
    lines.push(`data: ${line}`);
  }
  res.write(`${lines.join("\n")}\n\n`);
}

function writeSseComment(res: ServerResponse, comment: string): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`: ${comment}\n\n`);
}

function openSseHeaders(res: ServerResponse): ReturnType<typeof setInterval> {
  res.setTimeout(0);
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  const keepalive = setInterval(() => {
    writeSseComment(res, "keepalive");
  }, SSE_KEEPALIVE_MS);
  keepalive.unref?.();
  return keepalive;
}

class SseStream {
  readonly #req: IncomingMessage;
  readonly #res: ServerResponse;
  readonly #isClosing: () => boolean;
  readonly #trackCloser: SseStreamDeps["trackCloser"];
  readonly #buffered: SseFrame[] = [];
  readonly #disposers: (() => Promise<void> | void)[] = [];
  #opened = false;
  #ready = false;
  #ended = false;
  #disposed = false;
  #keepalive: ReturnType<typeof setInterval> | undefined;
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
    this.#keepalive = openSseHeaders(this.#res);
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
      this.#emit(frame);
    }
    this.#buffered.length = 0;
  }

  send(event: string, data: unknown, id?: string | number, terminal = false): void {
    if (this.#ended) return;
    const frame: SseFrame = {
      event,
      data,
      ...(id === undefined ? {} : { id }),
      ...(terminal ? { terminal: true } : {}),
    };
    if (!this.#ready) {
      this.#buffered.push(frame);
      return;
    }
    this.#emit(frame);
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
    if (terminalFrame !== undefined) {
      writeSseEvent(this.#res, terminalFrame.event, terminalFrame.data, terminalFrame.id);
    }
    if (!this.#res.writableEnded && !this.#res.destroyed) {
      this.#res.end();
    }
    await this.dispose();
  }

  #emit(frame: SseFrame): void {
    writeSseEvent(this.#res, frame.event, frame.data, frame.id);
    if (frame.terminal) {
      void this.finish();
    }
  }
}

const END_CLOSED_FRAME: SseFrame = { event: "end", data: { reason: "closed" } };

const MCP_OAUTH_SHUTDOWN_FRAME: SseFrame = {
  event: "error",
  data: { type: "error", code: "engine_closed", message: "Engine is closing" },
};

function toMcpOAuthSseFrame(event: McpOAuthEvent): SseFrame {
  return {
    event: event.type,
    data: event,
    terminal: event.type === "complete" || event.type === "error",
  };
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
  ): void {
    streamBufferedSession<LoginSseFrame>(
      req,
      res,
      (onFrame) => engine.providers.subscribeLogin(providerId, sessionId, onFrame),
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
          const summary = deriveProjectActivitySummary(event.state);
          const signature = JSON.stringify(summary);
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

  async function handleProjectStateStream(
    req: IncomingMessage,
    res: ServerResponse,
    projectId: string,
  ): Promise<void> {
    await new SseStream(req, res, deps).run(async (stream) => {
      stream.addDisposer(engine.acquireStream(projectId));
      let removed = false;
      stream.addDisposer(
        engine.subscribeStateEvents((event) => {
          if (event.projectId !== projectId || event.type !== "removed") return;
          removed = true;
          if (stream.opened && !stream.ended) {
            void stream.finish({ event: "removed", data: { projectId } });
          }
        }),
      );

      const handle = await engine.openProject(projectId);
      const initial = await handle.state(BACKGROUND_CONTEXT);
      if (!stream.open({ onServerClose: () => END_CLOSED_FRAME })) return;

      let lastVersion = initial.version;
      stream.flush();
      stream.send("state", initial);

      if (removed) {
        await stream.finish({ event: "removed", data: { projectId } });
        return;
      }

      if (!stream.ended) {
        stream.addDisposer(
          handle.subscribeState((state) => {
            if (stream.ended || state.version <= lastVersion) return;
            lastVersion = state.version;
            stream.send("state", state);
          }),
        );
      }
    });
  }

  async function handleWatchStream(
    req: IncomingMessage,
    res: ServerResponse,
    projectId: string,
    openWatch: (context: Context) => Promise<ConversationWatch>,
  ): Promise<void> {
    await new SseStream(req, res, deps).run(async (stream) => {
      stream.addDisposer(engine.acquireStream(projectId));
      let watchClosed = false;
      const watchAbort = new AbortController();
      const watch = await openWatch(withAbortSignal(watchAbort.signal, BACKGROUND_CONTEXT));
      stream.addDisposer(async () => {
        if (!watchClosed) {
          watchAbort.abort();
          await watch.stop().catch(() => undefined);
        }
      });

      if (!stream.open({ onServerClose: () => END_CLOSED_FRAME })) return;

      stream.flush();
      const initialId = watch.value.entries.at(-1)?.id ?? watch.value.before;
      stream.send("snapshot", { view: watch.value }, initialId);

      watch.start(async (call) => {
        if (stream.ended) return;
        if (call.kind === "value") {
          const entryId = call.value.entries.at(-1)?.id ?? call.value.before;
          stream.send("patch", { ops: call.ops, retired: call.retired }, entryId);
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
    return handleWatchStream(req, res, projectId, (ctx) =>
      engine.projects.watchRouter(projectId, ctx, window),
    );
  }

  function handleTicketStream(
    req: IncomingMessage,
    res: ServerResponse,
    projectId: string,
    ticketId: string,
    window: ConversationWindow | undefined,
  ): Promise<void> {
    return handleWatchStream(req, res, projectId, (ctx) =>
      engine.projects.watchTicket(projectId, ticketId, ctx, window),
    );
  }

  async function handleTaskStream(
    req: IncomingMessage,
    res: ServerResponse,
    projectId: string,
    ticketId: string,
    taskId: string,
    query: StreamTaskQuery,
  ): Promise<void> {
    await new SseStream(req, res, deps).run(async (stream) => {
      stream.addDisposer(engine.acquireStream(projectId));
      const taskStream = await engine.projects.subscribeTicketTaskStream(
        projectId,
        ticketId,
        taskId,
        query,
      );
      stream.addDisposer(() => taskStream.close());

      if (!stream.open({ onServerClose: () => END_CLOSED_FRAME })) return;

      stream.flush();
      stream.send("snapshot", taskStream.snapshot);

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

  function handleMcpOAuthStream(
    req: IncomingMessage,
    res: ServerResponse,
    serverName: string,
    sessionId: string,
    projectId?: string,
  ): void {
    streamBufferedSession<McpOAuthEvent>(
      req,
      res,
      (onEvent) => engine.mcp(projectId).subscribeOAuth(serverName, sessionId, onEvent),
      toMcpOAuthSseFrame,
      MCP_OAUTH_SHUTDOWN_FRAME,
    );
  }

  return {
    handleProjectSummariesStream,
    handleProjectStateStream,
    handleRouterStream,
    handleTicketStream,
    handleTaskStream,
    handleLoginStream,
    handleMcpOAuthStream,
  };
}
