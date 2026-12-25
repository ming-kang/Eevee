import type {
  ConversationView,
  ConversationWatch,
  ConversationWindow,
} from "@earendil-works/pi-durable";
import type { ProjectHandle } from "@eevee/core";
import type { LiveFrame, ProjectId, ProjectState } from "@eevee/protocol";
import type { Engine, LoginFrame, ScopedMcpHandle } from "./engine.ts";
import { EngineError } from "./engine-error.ts";
import {
  parseStreamTaskQuery,
  parseWindowParams,
  type StreamRoute,
  streamRoute,
} from "./http-io.ts";
import { TASK_PREFIXES, taskOwner, WORKER_PATH } from "./http-routes.ts";
import { type LiveStream, MAX_FRAME_BYTES } from "./live-stream.ts";

const SEND_DRAIN_TIMEOUT_MS = 30_000;
const SNAPSHOT_TARGET_BYTES = MAX_FRAME_BYTES / 2;

function snapshotBytes(view: ConversationView): number {
  return Buffer.byteLength(JSON.stringify({ view }));
}

function newestEntriesWithin(view: ConversationView, budget: number): number {
  let used = snapshotBytes({ ...view, entries: [] });
  let count = 0;
  for (const entry of view.entries.toReversed()) {
    used += Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (used > budget) break;
    count += 1;
  }
  return Math.max(1, count);
}

async function sendConversationFrame(
  stream: LiveStream,
  event: string,
  data: unknown,
): Promise<void> {
  if (stream.ended) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      if (!stream.ended) {
        void stream.finish({
          event: "end",
          data: { reason: "failed", message: "Conversation stream send timed out" },
        });
      }
      resolve();
    }, SEND_DRAIN_TIMEOUT_MS);
    timer.unref();
  });
  try {
    await Promise.race([stream.sendAndDrain(event, data), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function conversationEndFrame(watchEnd: Awaited<ConversationWatch["closed"]>): LiveFrame {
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

function openLogin(
  stream: LiveStream,
  subscribe: (onFrame: (frame: LoginFrame) => void) => () => void,
): void {
  stream.shutdownFrame = {
    event: "error",
    data: new EngineError("engine_closed", "Engine is closing").toProblem(),
  };
  stream.defer(
    subscribe(({ event, data }) => {
      stream.send(event, data);
      if (event === "complete" || event === "error") void stream.finish();
    }),
  );
}

export function createStreamRoutes(engine: Engine): readonly StreamRoute[] {
  async function acquireProject(stream: LiveStream, projectId: ProjectId): Promise<ProjectHandle> {
    const { handle, release } = await engine.acquireProject(projectId);
    stream.defer(release);
    return handle;
  }

  function openSummaries(stream: LiveStream): void {
    stream.send("snapshot", { summaries: engine.snapshotAllSummaries() });
    stream.defer(
      engine.subscribeActivity((event) => {
        if (event.type === "summary") {
          stream.send("summary", { projectId: event.projectId, summary: event.summary });
        } else {
          stream.send("removed", { projectId: event.projectId });
        }
      }),
    );
  }

  async function openProjectEvents(stream: LiveStream, projectId: ProjectId): Promise<void> {
    const project = await acquireProject(stream, projectId);
    let pending: ProjectState | undefined;
    let sent: ProjectState | undefined;
    let running = false;

    const kick = (next: ProjectState) => {
      pending = next;
      if (running || stream.ended) return;
      running = true;
      void (async () => {
        try {
          while (pending !== sent && !stream.ended) {
            const target = pending;
            if (target === undefined) break;
            await sendConversationFrame(stream, "snapshot", { state: target });
            sent = target;
          }
        } catch {
          void stream.finish();
        } finally {
          running = false;
        }
      })();
    };

    stream.defer(
      engine.subscribeActivity((event) => {
        if (event.type === "removed" && event.projectId === projectId)
          void stream.finish({ event: "removed", data: { projectId } });
      }),
    );
    stream.defer(project.subscribe(kick));
    void project.harness.closed.then((end) => {
      if (stream.ended) return;
      void stream.finish({
        event: "end",
        data: { reason: end.kind === "failed" ? "failed" : "closed" },
      });
    });
  }

  async function openConversation(
    stream: LiveStream,
    projectId: ProjectId,
    window: ConversationWindow | undefined,
    openWatch: (project: ProjectHandle, window?: ConversationWindow) => Promise<ConversationWatch>,
  ): Promise<void> {
    const project = await acquireProject(stream, projectId);
    const blobs = engine.projects.conversationBlobs(projectId);
    let watch = await openWatch(project, window);
    stream.defer(async () => {
      await watch.stop();
    });

    let view = blobs.project(watch.value);
    if (view.entries.length > 1 && snapshotBytes(view) > MAX_FRAME_BYTES) {
      const min = newestEntriesWithin(view, SNAPSHOT_TARGET_BYTES);
      const oversized = watch;
      watch = await openWatch(project, { min, max: min * 2 });
      await oversized.stop().catch(() => undefined);
      view = blobs.project(watch.value);
    }
    stream.send("snapshot", { view });
    if (stream.ended) return;

    watch.start(async (call) => {
      if (stream.ended) return;
      if (call.kind === "value") {
        await sendConversationFrame(stream, "patch", {
          ops: blobs.project(call.ops),
          retired: call.retired,
        });
      } else {
        const message = call.error instanceof Error ? call.error.message : String(call.error);
        await sendConversationFrame(stream, "failed", {
          message: message || "Conversation watch failed",
        });
      }
    });

    void watch.closed.then((watchEnd) => stream.finish(conversationEndFrame(watchEnd)));
  }

  function openMcpState(
    stream: LiveStream,
    mcp: Pick<ScopedMcpHandle, "getState" | "subscribe">,
  ): void {
    stream.shutdownFrame = { event: "end", data: { reason: "closed" } };
    let dirty = true;
    let running = false;
    const pump = async () => {
      if (running) return;
      running = true;
      try {
        while (dirty && !stream.ended) {
          dirty = false;
          await stream.sendAndDrain("state", mcp.getState());
        }
      } catch {
        void stream.finish();
      } finally {
        running = false;
      }
    };
    const unsubscribe = mcp.subscribe(() => {
      dirty = true;
      void pump();
    });
    stream.defer(unsubscribe);
    void pump();
  }

  const mcpStateRoutes = (["/mcp", "/projects/:projectId/mcp"] as const).map((prefix) =>
    streamRoute(`${prefix}/state/stream`, ({ stream, params }) => {
      const mcp = "projectId" in params ? engine.mcp(params.projectId) : engine.mcp();
      openMcpState(stream, mcp);
    }),
  );

  const loginRoutes = [
    streamRoute("/providers/:providerId/auth/login/:sessionId/stream", ({ stream, params }) =>
      openLogin(stream, (onFrame) =>
        engine.providers.subscribeLogin(params.providerId, params.sessionId, onFrame),
      ),
    ),
    ...(["/mcp", "/projects/:projectId/mcp"] as const).map((prefix) =>
      streamRoute(
        `${prefix}/servers/:serverName/auth/login/:sessionId/stream`,
        ({ stream, params }) => {
          const mcp = "projectId" in params ? engine.mcp(params.projectId) : engine.mcp();
          openLogin(stream, (onFrame) =>
            mcp.subscribeLogin(params.serverName, params.sessionId, onFrame),
          );
        },
      ),
    ),
  ];

  const taskRoutes = TASK_PREFIXES.map((prefix) =>
    streamRoute(`${prefix}/:taskId/stream`, async ({ stream, url, params }) => {
      const query = parseStreamTaskQuery(url);
      const project = await acquireProject(stream, params.projectId);
      const task = await project.backgroundTasks.subscribeStream(
        taskOwner(params),
        params.taskId,
        query,
      );
      stream.defer(() => task.close());

      stream.send("snapshot", task.snapshot);
      if (stream.ended) return;
      if (task.terminal) {
        void stream.finish({ event: "end", data: { reason: "terminal" } });
        return;
      }

      task.start({
        onChunk: (chunk) => stream.send("chunk", chunk),
        onStatus: (status) => stream.send("status", { task: status }),
        onEnd: (reason, message) => {
          const data = { reason, ...(message === undefined ? {} : { message }) };
          void stream.finish({ event: "end", data });
        },
      });
    }),
  );

  return [
    ...mcpStateRoutes,
    ...loginRoutes,
    ...taskRoutes,
    streamRoute("/projects/summary/stream", ({ stream }) => openSummaries(stream)),
    streamRoute("/projects/:projectId/events", ({ stream, params }) =>
      openProjectEvents(stream, params.projectId),
    ),
    streamRoute("/projects/:projectId/router/stream", ({ stream, url, params }) =>
      openConversation(stream, params.projectId, parseWindowParams(url), (project, window) =>
        project.router.watch(window),
      ),
    ),
    streamRoute(`${WORKER_PATH}/stream`, ({ stream, url, params }) =>
      openConversation(stream, params.projectId, parseWindowParams(url), (project, window) =>
        project.tickets.watch(params.ticketId, params.workerId, window),
      ),
    ),
  ];
}
