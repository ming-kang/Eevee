import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
  type BackgroundTaskRecord,
  notifyTaskOutput,
  type OutputReadOptions,
  type OutputSlice,
  openTaskStream,
  readOutputFileSlice,
  TASK_READ_MAX_BYTES,
} from "@eevee/agent";
import { BackgroundTaskId, TicketId, WorkerId } from "@eevee/protocol";
import { createEeveeClient, type TaskOwner, type TaskStreamEvent } from "@eevee/protocol/client";
import type { Engine } from "../src/engine.ts";
import { startEngineHttpServer } from "../src/http.ts";
import { TEST_PROJECT_ID, waitFor, withTempDir } from "./helpers.ts";

const TASK_ID = BackgroundTaskId.from(1);

const TICKET_OWNER: TaskOwner = {
  kind: "ticket",
  ticketId: TicketId.from(1),
  workerId: WorkerId.from(1),
};

function createStreamFixture(options: {
  readonly task: BackgroundTaskRecord;
  readonly conversationId: ConversationId;
  readonly readOutput: (
    record: BackgroundTaskRecord,
    opts?: OutputReadOptions,
  ) => Promise<OutputSlice>;
}) {
  let currentTask = options.task;
  const observers = new Set<(record?: BackgroundTaskRecord) => void>();

  const subscribeStream = (streamOpts?: OutputReadOptions) =>
    openTaskStream({
      conversationId: options.conversationId,
      record: currentTask,
      options: streamOpts,
      readTask: async () => currentTask,
      observeTask: (listener) => {
        observers.add(listener);
        return () => {
          observers.delete(listener);
        };
      },
      readOutput: (record, readOpts) => options.readOutput(record, readOpts),
    });

  const emitTask = (nextTask: BackgroundTaskRecord) => {
    currentTask = nextTask;
    for (const listener of [...observers]) listener(nextTask);
  };

  return { subscribeStream, emitTask };
}

test("openTaskStream reports onEnd('failed', message) when terminal drain throws", async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, "live.log");
    await writeFile(logPath, "hello\n");
    const convId = 1 as ConversationId;
    const runningTask: BackgroundTaskRecord = {
      id: TASK_ID,
      command: "echo hi",
      status: "running",
      startedAt: 1,
      logPath,
    };
    let terminalReads = 0;
    const { subscribeStream, emitTask } = createStreamFixture({
      task: runningTask,
      conversationId: convId,
      readOutput: async (record, opts) => {
        if (record.status === "completed") {
          terminalReads += 1;
          throw new Error("simulated terminal drain failure");
        }
        return readOutputFileSlice(logPath, opts);
      },
    });

    const stream = await subscribeStream();
    assert.equal(stream.terminal, false);
    const ended = new Promise<{ reason: string; message?: string }>((resolve) => {
      stream.start({
        onChunk: () => {},
        onStatus: () => {},
        onEnd: (reason, message) => resolve({ reason, message }),
      });
    });
    emitTask({ ...runningTask, status: "completed", exitCode: 0, endedAt: 2 });
    const result = await ended;
    assert.equal(result.reason, "failed");
    assert.equal(result.message, "simulated terminal drain failure");
    assert.ok(terminalReads >= 1);
  });
});

test("the task stream forwards end reason='failed' and message to the client", async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, "live.log");
    await writeFile(logPath, "initial\n");
    const convId = 2 as ConversationId;
    const runningTask: BackgroundTaskRecord = {
      id: TASK_ID,
      command: "echo live",
      status: "running",
      startedAt: 1,
      logPath,
    };
    const { subscribeStream, emitTask } = createStreamFixture({
      task: runningTask,
      conversationId: convId,
      readOutput: async (record, opts) => {
        if (record.status === "completed") throw new Error("disk log vanished");
        return readOutputFileSlice(logPath, opts);
      },
    });

    const stubEngine = {
      acquireProject: async () => ({
        handle: {
          backgroundTasks: {
            subscribeStream: (
              _owner: TaskOwner,
              _taskId: BackgroundTaskId,
              opts?: OutputReadOptions,
            ) => subscribeStream(opts),
          },
        },
        release: () => {},
      }),
    } as unknown as Engine;

    const server = await startEngineHttpServer(stubEngine, {
      port: 0,
      webDistDir: false,
    });
    try {
      const client = createEeveeClient({ baseUrl: server.url });
      const events: TaskStreamEvent[] = [];
      const loop = (async () => {
        for await (const evt of client.streamTask(TEST_PROJECT_ID, TICKET_OWNER, TASK_ID)) {
          events.push(evt);
          if (evt.type === "snapshot") {
            await rm(logPath, { force: true });
            emitTask({ ...runningTask, status: "completed", exitCode: 0, endedAt: 2 });
          }
        }
      })();
      await loop;
      assert.deepEqual(
        events.map((e) => e.type),
        ["snapshot", "end"],
      );
      const end = events[1];
      assert.equal(end?.type, "end");
      if (end?.type === "end") {
        assert.equal(end.reason, "failed");
        assert.equal(end.message, "disk log vanished");
      }
    } finally {
      await server.close();
    }
  });
});

test("openTaskStream with head mode catches up live disk bytes in bounded contiguous slices", async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, "stream.log");
    const convId = 3 as ConversationId;
    const headBytes = "H".repeat(255);
    const emoji = "🦀";
    const middleBytes = "M".repeat(TASK_READ_MAX_BYTES + 123);
    let currentText = `${headBytes}${emoji}${middleBytes}`;
    await writeFile(logPath, currentText, "utf8");
    const runningTask: BackgroundTaskRecord = {
      id: TASK_ID,
      command: "emit-many",
      status: "running",
      startedAt: 1,
      logPath,
    };
    const { subscribeStream, emitTask } = createStreamFixture({
      task: runningTask,
      conversationId: convId,
      readOutput: async (_record, opts) => readOutputFileSlice(logPath, opts),
    });

    const stream = await subscribeStream({ mode: "head", bytes: 256 });
    assert.equal(stream.snapshot.output.fromByte, 0);
    assert.equal(stream.snapshot.output.endByte, 255);
    assert.equal(stream.snapshot.output.text, headBytes);

    const bufferedLiveChunk = "LIVE_BUFFERED_1\n";
    currentText += bufferedLiveChunk;
    await writeFile(logPath, currentText, "utf8");

    const chunks: { text: string; fromByte: number; endByte: number; totalBytes: number }[] = [];
    const statuses: string[] = [];
    const ended = new Promise<string>((resolve) => {
      stream.start({
        onChunk: (chunk) => chunks.push(chunk),
        onStatus: (task) => statuses.push(task.status),
        onEnd: (reason) => resolve(reason),
      });
    });

    const activeLiveChunk = "LIVE_AFTER_START\n";
    currentText += activeLiveChunk;
    await writeFile(logPath, currentText, "utf8");
    notifyTaskOutput(logPath);

    emitTask({ ...runningTask, status: "queued" });
    emitTask({ ...runningTask, status: "stopping" });
    const terminalTailChunk = "TERMINAL_TAIL\n";
    currentText += terminalTailChunk;
    await writeFile(logPath, currentText, "utf8");
    emitTask({ ...runningTask, status: "completed", exitCode: 0, endedAt: 2 });

    assert.equal(await ended, "completed");
    assert.deepEqual(statuses, ["stopping", "completed"]);

    let expectedByte = stream.snapshot.output.endByte;
    let combined = stream.snapshot.output.text;
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      assert.equal(chunk.fromByte, expectedByte);
      assert.equal(chunk.endByte, chunk.fromByte + Buffer.byteLength(chunk.text, "utf8"));
      assert.ok(chunk.endByte - chunk.fromByte <= TASK_READ_MAX_BYTES);
      expectedByte = chunk.endByte;
      combined += chunk.text;
    }
    assert.equal(combined, currentText);
    assert.equal(expectedByte, Buffer.byteLength(currentText, "utf8"));
  });
});

test("openTaskStream with head mode catches up disk bytes written after subscription", async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, "task.log");
    const convId = 4 as ConversationId;
    const preRetained = `${"A".repeat(400)}pre-retained\n`;
    const retained = "retained-live\n";
    let currentFullText = `${preRetained}${retained}`;
    await writeFile(logPath, currentFullText, "utf8");
    const runningTask: BackgroundTaskRecord = {
      id: TASK_ID,
      command: "stream-big",
      status: "running",
      startedAt: 1,
      logPath,
    };
    const { subscribeStream, emitTask } = createStreamFixture({
      task: runningTask,
      conversationId: convId,
      readOutput: async (_record, opts) => readOutputFileSlice(logPath, opts),
    });
    const stream = await subscribeStream({ mode: "head", bytes: 256 });
    assert.equal(stream.snapshot.output.fromByte, 0);
    assert.equal(stream.snapshot.output.endByte, 256);

    const chunks: { text: string; fromByte: number; endByte: number }[] = [];
    const ended = new Promise<string>((resolve) => {
      stream.start({
        onChunk: (chunk) => chunks.push(chunk),
        onStatus: () => {},
        onEnd: (reason) => resolve(reason),
      });
    });
    const liveChunk = "after-sub-live\n";
    currentFullText += liveChunk;
    await writeFile(logPath, currentFullText, "utf8");
    notifyTaskOutput(logPath);
    await waitFor(() => chunks.some((c) => c.text.includes("after-sub-live")), "catch-up + live");
    emitTask({ ...runningTask, status: "completed", exitCode: 0, endedAt: 2 });
    assert.equal(await ended, "completed");

    let expectedByte = stream.snapshot.output.endByte;
    let combined = stream.snapshot.output.text;
    for (const chunk of chunks) {
      assert.equal(chunk.fromByte, expectedByte);
      assert.equal(chunk.endByte, chunk.fromByte + Buffer.byteLength(chunk.text, "utf8"));
      expectedByte = chunk.endByte;
      combined += chunk.text;
    }
    assert.equal(combined, currentFullText);
  });
});
