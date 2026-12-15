import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { CommitObserver, ConversationId, DocumentId, Seq } from "@earendil-works/pi-durable";
import {
  type BackgroundTaskRecord,
  observeConversationTask,
  type RunningCommand,
  sliceRetainedOutput,
  TASK_READ_MAX_BYTES,
  TASK_RECORD_DOC_KIND,
  TaskManager,
} from "@eevee/agent";
import type { OutputReadOptions, ProjectHandle } from "@eevee/core";
import { EeveeClient, type TaskOwner, type TaskStreamEvent } from "@eevee/protocol/client";
import { subscribeTaskStream } from "../src/engine-task-stream.ts";
import { startEngineHttpServer } from "../src/http.ts";
import type { Engine } from "../src/index.ts";
import { terminateProcessTree } from "../src/process-tree.ts";
import { waitFor, withTempDir } from "./helpers.ts";

const TICKET_OWNER: TaskOwner = {
  kind: "ticket",
  ticketId: "tk-0a1b2c3d",
  conversationId: 1,
};

function createStubHandle(options: {
  readonly task: BackgroundTaskRecord;
  readonly taskManager: TaskManager;
  readonly conversationId: ConversationId;
  readonly readOutput: (
    opts?: OutputReadOptions,
  ) => ReturnType<ProjectHandle["backgroundTasks"]["read"]>;
}) {
  let currentTask = options.task;
  let nextSeq = 1;
  const commitObservers = new Set<CommitObserver>();
  const harness = {
    snapshot: async () => currentTask,
    observeCommits: (observer: CommitObserver) => {
      commitObservers.add(observer);
      return {
        detach: () => {
          commitObservers.delete(observer);
        },
      };
    },
  };

  const handle = {
    tasks: options.taskManager,
    harness,
    backgroundTasks: {
      subscribeStream: (_owner: TaskOwner, _taskId: string, streamOpts?: OutputReadOptions) =>
        options.taskManager.openStream({
          conversationId: options.conversationId,
          record: currentTask,
          ...(streamOpts === undefined ? {} : { options: streamOpts }),
          readTask: async () => currentTask,
          observeTask: (listener) =>
            observeConversationTask(harness, options.conversationId, currentTask.id, listener),
          readOutput: async (_rec, readOpts) => (await options.readOutput(readOpts)).output,
        }),
    },
  } as unknown as ProjectHandle;

  const emitTask = (nextTask: BackgroundTaskRecord) => {
    currentTask = nextTask;
    const seq = nextSeq++ as Seq;
    for (const observer of [...commitObservers]) {
      observer.advance(
        {
          seq,
          changes: [
            {
              type: "document",
              kind: "change",
              conversationId: options.conversationId,
              version: 1,
              ops: [],
              record: {
                id: 1 as DocumentId,
                kind: TASK_RECORD_DOC_KIND,
                key: nextTask.id,
                createdAt: 1 as Seq,
                scope: { kind: "conversation", conversationId: options.conversationId },
                history: "latest",
                fork: "initial",
              },
              value: { ...nextTask },
            },
          ],
        },
        BACKGROUND_CONTEXT,
      );
    }
  };

  return { handle, emitTask };
}

test("subscribeTaskStream reports onEnd('failed', message) when terminal drain throws", async () => {
  const manager = new TaskManager();
  const convId = 1 as ConversationId;
  const runningTask: BackgroundTaskRecord = {
    id: "task-1",
    command: "echo hi",
    status: "running",
    startedAt: 1,
  };
  let outputText = "hello\n";
  const listeners = new Set<(chunk: string) => void>();
  const running: RunningCommand = {
    shell: "bash",
    command: "echo hi",
    rewrittenNul: false,
    settled: false,
    ready: Promise.resolve(),
    killed: false,
    done: new Promise(() => {}),
    output: () => ({
      text: outputText,
      totalBytes: Buffer.byteLength(outputText, "utf8"),
      droppedBytes: 0,
    }),
    outputBytes: () => {
      const bytes = Buffer.from(outputText, "utf8");
      return { bytes, totalBytes: bytes.length, droppedBytes: 0 };
    },
    onOutput: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    kill: () => {},
    detachCancel: () => {},
  };
  manager.attach(convId, "task-1", running);

  let readCalls = 0;
  const { handle, emitTask } = createStubHandle({
    task: runningTask,
    taskManager: manager,
    conversationId: convId,
    readOutput: async () => {
      readCalls += 1;
      throw new Error("simulated terminal drain failure");
    },
  });

  const stream = await subscribeTaskStream(handle, TICKET_OWNER, "task-1");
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
  assert.equal(readCalls, 1);

  outputText += "ignored";
  for (const listener of listeners) listener("ignored");
  assert.equal(listeners.size, 0);
  manager.killAll();
});

test("handleTaskStream forwards end reason='failed' and message over SSE", async () => {
  const manager = new TaskManager();
  const convId = 2 as ConversationId;
  const runningTask: BackgroundTaskRecord = {
    id: "task-1",
    command: "echo sse",
    status: "running",
    startedAt: 1,
  };
  const running: RunningCommand = {
    shell: "bash",
    command: "echo sse",
    rewrittenNul: false,
    settled: false,
    ready: Promise.resolve(),
    killed: false,
    done: new Promise(() => {}),
    output: () => ({ text: "initial\n", totalBytes: 8, droppedBytes: 0 }),
    outputBytes: () => ({
      bytes: Buffer.from("initial\n", "utf8"),
      totalBytes: 8,
      droppedBytes: 0,
    }),
    onOutput: () => () => {},
    kill: () => {},
    detachCancel: () => {},
  };
  manager.attach(convId, "task-1", running);

  const { handle, emitTask } = createStubHandle({
    task: runningTask,
    taskManager: manager,
    conversationId: convId,
    readOutput: async () => {
      throw new Error("disk log vanished");
    },
  });

  const stubEngine = {
    projects: {
      subscribeTaskStream: (
        _projectId: string,
        owner: TaskOwner,
        taskId: string,
        opts?: OutputReadOptions,
      ) => subscribeTaskStream(handle, owner, taskId, opts),
    },
  } as unknown as Engine;

  const server = await startEngineHttpServer(stubEngine, {
    port: 0,
    webDistDir: false,
  });
  try {
    const client = new EeveeClient({ baseUrl: server.url });
    const events: TaskStreamEvent[] = [];
    const loop = (async () => {
      for await (const evt of client.streamTask("proj-1", TICKET_OWNER, "task-1")) {
        events.push(evt);
        if (evt.type === "snapshot") {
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
    manager.killAll();
  }
});

test("subscribeTaskStream with head mode catches up [endByte, live.totalBytes) in bounded slices before live chunks", async () => {
  const manager = new TaskManager();
  const convId = 3 as ConversationId;
  const runningTask: BackgroundTaskRecord = {
    id: "task-1",
    command: "emit-many",
    status: "running",
    startedAt: 1,
  };

  const headBytes = "H".repeat(255);
  const emoji = "🦀";
  const middleBytes = "M".repeat(TASK_READ_MAX_BYTES + 123);
  const initialTotalText = `${headBytes}${emoji}${middleBytes}`;
  let currentText = initialTotalText;
  const listeners = new Set<(chunk: string) => void>();

  const running: RunningCommand = {
    shell: "bash",
    command: "emit-many",
    rewrittenNul: false,
    settled: false,
    ready: Promise.resolve(),
    killed: false,
    done: new Promise(() => {}),
    output: () => ({
      text: currentText,
      totalBytes: Buffer.byteLength(currentText, "utf8"),
      droppedBytes: 0,
    }),
    outputBytes: () => {
      const bytes = Buffer.from(currentText, "utf8");
      return { bytes, totalBytes: bytes.length, droppedBytes: 0 };
    },
    onOutput: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    kill: () => {},
    detachCancel: () => {},
  };
  manager.attach(convId, "task-1", running);

  const { handle, emitTask } = createStubHandle({
    task: runningTask,
    taskManager: manager,
    conversationId: convId,
    readOutput: async (opts) => ({
      task: { ...runningTask, status: "completed", exitCode: 0, endedAt: 2 },
      output: sliceRetainedOutput(
        Buffer.from(currentText, "utf8"),
        0,
        Buffer.byteLength(currentText, "utf8"),
        opts,
      ),
    }),
  });

  const stream = await subscribeTaskStream(handle, TICKET_OWNER, "task-1", {
    mode: "head",
    bytes: 256,
  });

  const bufferedLiveChunk = "LIVE_BUFFERED_1\n";
  currentText += bufferedLiveChunk;
  for (const listener of listeners) listener(bufferedLiveChunk);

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
  for (const listener of listeners) listener(activeLiveChunk);

  emitTask({ ...runningTask, status: "queued" });
  emitTask({ ...runningTask, status: "stopping" });
  const terminalTailChunk = "TERMINAL_TAIL\n";
  currentText += terminalTailChunk;
  emitTask({ ...runningTask, status: "completed", exitCode: 0, endedAt: 2 });

  assert.equal(await ended, "completed");
  assert.deepEqual(statuses, ["stopping", "completed"]);

  assert.equal(stream.snapshot.output.fromByte, 0);
  assert.equal(stream.snapshot.output.endByte, 255);
  assert.equal(stream.snapshot.output.text, headBytes);

  let expectedByte = stream.snapshot.output.endByte;
  let combined = stream.snapshot.output.text;
  assert.ok(chunks.length >= 4);
  for (const chunk of chunks) {
    assert.equal(chunk.fromByte, expectedByte);
    assert.equal(chunk.endByte, chunk.fromByte + Buffer.byteLength(chunk.text, "utf8"));
    assert.ok(chunk.endByte - chunk.fromByte <= TASK_READ_MAX_BYTES);
    expectedByte = chunk.endByte;
    combined += chunk.text;
  }
  assert.equal(combined, currentText);
  assert.equal(expectedByte, Buffer.byteLength(currentText, "utf8"));
  manager.killAll();
});

test("subscribeTaskStream with head mode catches up pre-retained disk bytes when droppedBytes > 0", async () => {
  await withTempDir(async (dir) => {
    const manager = new TaskManager();
    const convId = 4 as ConversationId;
    const logPath = join(dir, "task.log");
    const preRetained = `${"A".repeat(400)}pre-retained\n`;
    const retained = "retained-live\n";
    const diskText = `${preRetained}${retained}`;
    await writeFile(logPath, diskText, "utf8");

    const droppedBytes = Buffer.byteLength(preRetained, "utf8");
    const runningTask: BackgroundTaskRecord = {
      id: "task-1",
      command: "stream-big",
      status: "running",
      startedAt: 1,
      logPath,
    };

    let currentFullText = diskText;
    let currentRetained = retained;
    const listeners = new Set<(chunk: string) => void>();
    const running: RunningCommand = {
      shell: "bash",
      command: "stream-big",
      rewrittenNul: false,
      settled: false,
      ready: Promise.resolve(),
      killed: false,
      done: new Promise(() => {}),
      output: () => ({
        text: currentRetained,
        totalBytes: Buffer.byteLength(currentFullText, "utf8"),
        droppedBytes,
      }),
      outputBytes: () => ({
        bytes: Buffer.from(currentRetained, "utf8"),
        totalBytes: Buffer.byteLength(currentFullText, "utf8"),
        droppedBytes,
      }),
      onOutput: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      kill: () => {},
      detachCancel: () => {},
    };
    manager.attach(convId, "task-1", running);

    const { handle, emitTask } = createStubHandle({
      task: runningTask,
      taskManager: manager,
      conversationId: convId,
      readOutput: async (opts) => ({
        task: runningTask,
        output: await manager.readOutput(convId, "task-1", runningTask, opts),
      }),
    });

    const stream = await subscribeTaskStream(handle, TICKET_OWNER, "task-1", {
      mode: "head",
      bytes: 256,
    });
    assert.equal(stream.snapshot.output.fromByte, 0);
    assert.equal(stream.snapshot.output.endByte, 256);

    const liveChunk = "after-sub-live\n";
    currentFullText += liveChunk;
    currentRetained += liveChunk;
    await writeFile(logPath, currentFullText, "utf8");
    for (const listener of listeners) listener(liveChunk);

    const chunks: { text: string; fromByte: number; endByte: number }[] = [];
    const ended = new Promise<string>((resolve) => {
      stream.start({
        onChunk: (chunk) => chunks.push(chunk),
        onStatus: () => {},
        onEnd: (reason) => resolve(reason),
      });
    });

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
    manager.killAll();
  });
});

const launcherScript = `
const { spawn } = require("node:child_process");
const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "inherit",
  detached: process.platform === "win32",
  windowsHide: true,
});
console.log(worker.pid);
setInterval(() => {}, 1000);
`;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("terminateProcessTree stops a launcher together with the worker it started", async () => {
  const launcher = spawn(process.execPath, ["-e", launcherScript], {
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  const [firstLine] = await once(launcher.stdout.setEncoding("utf8"), "data");
  const workerPid = Number(String(firstLine).trim());
  try {
    assert.ok(isAlive(workerPid));
    const closed = once(launcher, "close").then(() => "closed");
    await terminateProcessTree(launcher);
    assert.equal(
      await Promise.race([closed, delay(5_000, "worker still holds the pipe", { ref: false })]),
      "closed",
    );
    assert.equal(isAlive(workerPid), false);
  } finally {
    if (isAlive(workerPid)) process.kill(workerPid);
    launcher.stdout.destroy();
  }
});

test("terminateProcessTree resolves for a process that already exited", async () => {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
  await once(child, "close");
  await terminateProcessTree(child);
});
