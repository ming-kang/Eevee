import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { CommitObserver, ConversationId, DocumentId, Seq } from "@earendil-works/pi-durable";
import {
  type BackgroundTaskRecord,
  describeTaskOutcome,
  isTaskActiveStatus,
  isTaskTerminalStatus,
  MAX_FILTER_SCAN_BYTES,
  needsDiskFallback,
  observeConversationTask,
  type RunningCommand,
  readOutputFileSlice,
  resolveTaskId,
  sliceOutputText,
  sliceRetainedOutput,
  TaskManager,
  TaskRecordDoc,
  taskStatusPhase,
  utf8TailBytes,
} from "../src/extensions/tasks/index.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-tasks-output-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("task status predicates and describeTaskOutcome handle all 8 statuses", () => {
  const active: BackgroundTaskRecord["status"][] = ["queued", "running", "stopping"];
  const terminal: BackgroundTaskRecord["status"][] = [
    "completed",
    "failed",
    "timed_out",
    "cancelled",
    "interrupted",
  ];
  for (const status of active) {
    assert.equal(isTaskActiveStatus(status), true);
    assert.equal(isTaskTerminalStatus(status), false);
  }
  for (const status of terminal) {
    assert.equal(isTaskActiveStatus(status), false);
    assert.equal(isTaskTerminalStatus(status), true);
  }

  const base = { id: "task-1", command: "cmd", startedAt: 1 };
  assert.equal(describeTaskOutcome({ ...base, status: "queued" }), "queued");
  assert.equal(describeTaskOutcome({ ...base, status: "running" }), "running");
  assert.equal(describeTaskOutcome({ ...base, status: "stopping" }), "stopping");
  assert.equal(
    describeTaskOutcome({ ...base, status: "completed", exitCode: 0 }),
    "completed with code 0",
  );
  assert.equal(describeTaskOutcome({ ...base, status: "completed" }), "completed");
  assert.equal(
    describeTaskOutcome({ ...base, status: "failed", exitCode: 2 }),
    "failed with code 2",
  );
  assert.equal(describeTaskOutcome({ ...base, status: "failed", error: "boom" }), "failed: boom");
  assert.equal(
    describeTaskOutcome({ ...base, status: "timed_out", error: "timeout:5" }),
    "timed out after 5s",
  );
  assert.equal(describeTaskOutcome({ ...base, status: "cancelled" }), "cancelled");
  assert.equal(
    describeTaskOutcome({ ...base, status: "cancelled", cancelReason: "user" }),
    "cancelled by user",
  );
  assert.equal(
    describeTaskOutcome({ ...base, status: "interrupted", error: "Interrupted by host restart" }),
    "Interrupted by host restart",
  );
});

test("resolveTaskId resolves exact, case-insensitive, prefix, suffix, ambiguous, and not_found", () => {
  const records: BackgroundTaskRecord[] = [
    { id: "task-1", command: "echo 1", status: "completed", startedAt: 1 },
    { id: "task-2", command: "echo 2", status: "running", startedAt: 2 },
    { id: "task-10", command: "echo 10", status: "running", startedAt: 3 },
  ];

  assert.deepEqual(resolveTaskId(records, "task-1"), { kind: "match", record: records[0] });
  assert.deepEqual(resolveTaskId(records, "TASK-2"), { kind: "match", record: records[1] });
  assert.deepEqual(resolveTaskId(records, "2"), { kind: "match", record: records[1] });
  assert.deepEqual(resolveTaskId(records, "10"), { kind: "match", record: records[2] });
  assert.deepEqual(resolveTaskId(records, "task-2"), { kind: "match", record: records[1] });

  const ambiguousSuffix = resolveTaskId(records, "1");
  assert.equal(ambiguousSuffix.kind, "ambiguous");
  if (ambiguousSuffix.kind === "ambiguous") {
    assert.deepEqual(
      ambiguousSuffix.matches.map((m) => m.id),
      ["task-1", "task-10"],
    );
  }

  const ambiguousPrefix = resolveTaskId(records, "task-");
  assert.equal(ambiguousPrefix.kind, "ambiguous");
  assert.deepEqual(resolveTaskId(records, "task-99"), { kind: "not_found" });
  assert.deepEqual(resolveTaskId(records, "  "), { kind: "not_found" });
});

test("endByte backward paging walks multi-byte UTF-8 file cleanly without splitting codepoints", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "paging.log");
    const content = `${"a".repeat(300)}€${"b".repeat(300)}`;
    await writeFile(file, content, "utf8");

    const page1 = await readOutputFileSlice(file, { mode: "tail", bytes: 301 });
    assert.equal(page1.fromByte, 303);
    assert.equal(page1.endByte, 603);
    assert.equal(page1.text, "b".repeat(300));
    assert.equal(page1.truncated, true);

    const page2 = await readOutputFileSlice(file, {
      mode: "tail",
      bytes: 301,
      endByte: page1.fromByte,
    });
    assert.equal(page2.fromByte, 2);
    assert.equal(page2.endByte, 303);
    assert.equal(page2.text, `${"a".repeat(298)}€`);
    assert.equal(page2.truncated, true);

    const page3 = await readOutputFileSlice(file, {
      mode: "tail",
      bytes: 301,
      endByte: page2.fromByte,
    });
    assert.equal(page3.fromByte, 0);
    assert.equal(page3.endByte, 2);
    assert.equal(page3.text, "aa");
    assert.equal(page3.truncated, true);

    const empty = await readOutputFileSlice(file, { mode: "tail", bytes: 301, endByte: 0 });
    assert.equal(empty.fromByte, 0);
    assert.equal(empty.endByte, 0);
    assert.equal(empty.text, "");
  });
});

test("filter supports case-insensitive substrings, /regex/flags, and rejects invalid regexes", async () => {
  const sample = [
    "info: booting service",
    "WARN: cache cold",
    "error: failed to connect",
    "debug: /usr/bin/node started",
    "ERROR: timeout",
  ].join("\n");

  const sub = sliceOutputText(sample, { filter: "error" });
  assert.equal(sub.matchedLines, 2);
  assert.equal(sub.totalMatchedLines, 2);
  assert.equal(sub.scanTruncated, false);
  assert.equal(sub.truncated, false);
  assert.equal(sub.text, "3: error: failed to connect\n5: ERROR: timeout");

  const regexCaseSensitive = sliceOutputText(sample, { filter: "/ERROR:/" });
  assert.equal(regexCaseSensitive.matchedLines, 1);
  assert.equal(regexCaseSensitive.totalMatchedLines, 1);
  assert.equal(regexCaseSensitive.text, "5: ERROR: timeout");

  const regexGlobal = sliceOutputText(sample, { filter: "/error:/gi" });
  assert.equal(regexGlobal.matchedLines, 2);
  assert.equal(regexGlobal.totalMatchedLines, 2);

  const pathSub = sliceOutputText(sample, { filter: "/usr/bin/node" });
  assert.equal(pathSub.matchedLines, 1);
  assert.equal(pathSub.text, "4: debug: /usr/bin/node started");

  assert.throws(() => sliceOutputText(sample, { filter: "/[unclosed/i" }), /Invalid filter/);
  assert.throws(() => sliceOutputText(sample, { filter: "/abc/ii" }), /Invalid filter/);
});

test("contextLines validates 0..5, requires filter, merges overlaps, and uses -- between disjoint hunks", async () => {
  const lines = [
    "line 1",
    "hit A",
    "line 3",
    "hit B",
    "line 5",
    "line 6",
    "line 7",
    "line 8",
    "hit C",
    "line 10",
  ].join("\n");

  assert.throws(() => sliceOutputText(lines, { contextLines: 1 }), /contextLines requires filter/);
  assert.throws(() => sliceOutputText(lines, { contextLines: 0 }), /contextLines requires filter/);
  assert.throws(
    () => sliceOutputText(lines, { filter: "hit", contextLines: -1 }),
    /Invalid contextLines/,
  );
  assert.throws(
    () => sliceOutputText(lines, { filter: "hit", contextLines: 6 }),
    /Invalid contextLines/,
  );
  assert.throws(
    () => sliceOutputText(lines, { filter: "hit", contextLines: 1.5 }),
    /Invalid contextLines/,
  );

  const zeroCtx = sliceOutputText(lines, { filter: "hit", contextLines: 0 });
  assert.equal(zeroCtx.text, "2: hit A\n4: hit B\n9: hit C");
  assert.equal(zeroCtx.matchedLines, 3);
  assert.equal(zeroCtx.totalMatchedLines, 3);

  const oneCtx = sliceOutputText(lines, { filter: "hit", contextLines: 1 });
  assert.equal(
    oneCtx.text,
    [
      "1- line 1",
      "2: hit A",
      "3- line 3",
      "4: hit B",
      "5- line 5",
      "--",
      "8- line 8",
      "9: hit C",
      "10- line 10",
    ].join("\n"),
  );
  assert.equal(oneCtx.matchedLines, 3);
  assert.equal(oneCtx.totalMatchedLines, 3);

  await withTempDir(async (dir) => {
    const file = join(dir, "ctx.log");
    await writeFile(file, lines, "utf8");
    const fromFile = await readOutputFileSlice(file, { filter: "hit", contextLines: 1 });
    assert.equal(fromFile.text, oneCtx.text);
  });
});

test("filter clamps output to clampReadBytes in head and tail modes while reporting totalMatchedLines", () => {
  const many = Array.from(
    { length: 40 },
    (_, i) => `match-${String(i + 1).padStart(2, "0")}-${"x".repeat(30)}`,
  ).join("\n");
  const head = sliceOutputText(many, { filter: "match-", mode: "head", bytes: 256 });
  assert.equal(head.truncated, true);
  assert.equal(head.totalMatchedLines, 40);
  assert.ok((head.matchedLines ?? 0) > 0 && (head.matchedLines ?? 0) < 40);
  assert.ok(Buffer.byteLength(head.text, "utf8") <= 256);
  assert.ok(head.text.includes("1: match-01-"));

  const tail = sliceOutputText(many, { filter: "match-", mode: "tail", bytes: 256 });
  assert.equal(tail.truncated, true);
  assert.equal(tail.totalMatchedLines, 40);
  assert.ok((tail.matchedLines ?? 0) > 0 && (tail.matchedLines ?? 0) < 40);
  assert.ok(Buffer.byteLength(tail.text, "utf8") <= 256);
  assert.ok(tail.text.includes("40: match-40-"));

  const retained = sliceRetainedOutput(
    Buffer.from(many, "utf8"),
    100,
    100 + Buffer.byteLength(many),
    {
      filter: "match-",
      mode: "tail",
      bytes: 256,
    },
  );
  assert.equal(retained.totalMatchedLines, 40);
  assert.ok(retained.text.includes("40: match-40-"));
});

test("readOutputFileSlice caps filtered scan at MAX_FILTER_SCAN_BYTES (20 MiB) and sets scanTruncated", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "huge.log");
    const filler = Buffer.alloc(1024 * 1024, "a");
    filler[filler.length - 1] = 0x0a;

    const headMarker = Buffer.from("HEAD_NEEDLE\n", "utf8");
    const tailMarker = Buffer.from("TAIL_NEEDLE\n", "utf8");
    const parts: Buffer[] = [headMarker];
    for (let i = 0; i < 21; i += 1) {
      parts.push(filler);
    }
    parts.push(tailMarker);
    await writeFile(file, Buffer.concat(parts));

    const tailScan = await readOutputFileSlice(file, { filter: "NEEDLE", mode: "tail" });
    assert.equal(tailScan.scanTruncated, true);
    assert.equal(tailScan.truncated, true);
    assert.equal(tailScan.totalMatchedLines, 1);
    assert.ok(tailScan.text.includes("TAIL_NEEDLE"), tailScan.text);
    assert.equal(tailScan.text.includes("HEAD_NEEDLE"), false);
    assert.equal(tailScan.endByte, Buffer.concat(parts).length);
    assert.equal(tailScan.endByte - tailScan.fromByte, MAX_FILTER_SCAN_BYTES);

    const headScan = await readOutputFileSlice(file, { filter: "NEEDLE", mode: "head" });
    assert.equal(headScan.scanTruncated, true);
    assert.equal(headScan.truncated, true);
    assert.equal(headScan.totalMatchedLines, 1);
    assert.ok(headScan.text.includes("HEAD_NEEDLE"), headScan.text);
    assert.equal(headScan.text.includes("TAIL_NEEDLE"), false);
    assert.equal(headScan.fromByte, 0);
    assert.equal(headScan.endByte, MAX_FILTER_SCAN_BYTES);
  });
});

test("needsDiskFallback, utf8TailBytes, taskStatusPhase, and observeConversationTask behave consistently", () => {
  assert.equal(needsDiskFallback(0, 1000, { mode: "head" }), false);
  assert.equal(needsDiskFallback(500, 1000, { mode: "head" }), true);
  assert.equal(needsDiskFallback(500, 1000, { mode: "head", sinceBytes: 500 }), false);
  assert.equal(needsDiskFallback(500, 1000, { mode: "tail", bytes: 256 }), false);
  assert.equal(needsDiskFallback(500, 1000, { mode: "tail", bytes: 800 }), true);
  assert.equal(needsDiskFallback(500, 1000, { filter: "err" }), true);
  assert.equal(needsDiskFallback(500, 1000, { mode: "tail", endByte: 400 }), true);

  const utf8Sample = Buffer.from("abc🦀xyz", "utf8");
  const tail = utf8TailBytes(utf8Sample, 5);
  assert.equal(tail.text, "xyz");
  assert.equal(tail.fromByte, 7);

  assert.ok(taskStatusPhase("queued") < taskStatusPhase("running"));
  assert.ok(taskStatusPhase("running") < taskStatusPhase("stopping"));
  assert.ok(taskStatusPhase("stopping") < taskStatusPhase("completed"));
  assert.equal(taskStatusPhase("completed"), taskStatusPhase("failed"));

  const observers = new Set<CommitObserver>();
  const seen: BackgroundTaskRecord[] = [];
  const detach = observeConversationTask(
    {
      observeCommits: (observer) => {
        observers.add(observer);
        return {
          detach: () => {
            observers.delete(observer);
          },
        };
      },
    },
    3 as ConversationId,
    "task-2",
    (record) => seen.push(record),
  );

  for (const obs of observers) {
    obs.advance(
      {
        seq: 1 as Seq,
        changes: [
          {
            type: "document",
            kind: "change",
            conversationId: 3 as ConversationId,
            version: 1,
            ops: [],
            record: {
              id: 1 as DocumentId,
              kind: TaskRecordDoc.definition.kind,
              key: "task-1",
              createdAt: 1 as Seq,
              scope: { kind: "conversation", conversationId: 3 as ConversationId },
              history: "latest",
              fork: "initial",
            },
            value: { id: "task-1", command: "other", status: "completed", startedAt: 1 },
          },
          {
            type: "document",
            kind: "change",
            conversationId: 3 as ConversationId,
            version: 1,
            ops: [],
            record: {
              id: 2 as DocumentId,
              kind: TaskRecordDoc.definition.kind,
              key: "task-2",
              createdAt: 1 as Seq,
              scope: { kind: "conversation", conversationId: 3 as ConversationId },
              history: "latest",
              fork: "initial",
            },
            value: { id: "task-2", command: "target", status: "stopping", startedAt: 2 },
          },
        ],
      },
      BACKGROUND_CONTEXT,
    );
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.id, "task-2");
  assert.equal(seen[0]?.status, "stopping");
  detach();
  assert.equal(observers.size, 0);
});

test("TaskManager.openStream returns terminal snapshot immediately for finished tasks", async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, "done.log");
    await writeFile(logPath, "done output\n", "utf8");
    const manager = new TaskManager();
    const record: BackgroundTaskRecord = {
      id: "task-done",
      command: "echo done",
      status: "completed",
      exitCode: 0,
      startedAt: 1,
      endedAt: 2,
      logPath,
    };
    let observed = false;
    const stream = await manager.openStream({
      conversationId: 1 as ConversationId,
      record,
      readTask: async () => record,
      observeTask: () => {
        observed = true;
        return () => {};
      },
    });
    assert.equal(stream.terminal, true);
    assert.equal(observed, false);
    assert.equal(stream.snapshot.output.text, "done output\n");
  });
});

test("TaskManager.openStream on a queued task attaches live output seamlessly via onTaskStarted", async () => {
  const manager = new TaskManager({ maxActivePerConversation: 1, maxActiveTotal: 1 });
  const convId = 9 as ConversationId;
  let finishBlocker!: () => void;
  let blockerSettled = false;
  const blocker: RunningCommand = {
    shell: "bash",
    command: "blocker",
    rewrittenNul: false,
    get settled() {
      return blockerSettled;
    },
    ready: Promise.resolve(),
    killed: false,
    done: new Promise((resolve) => {
      finishBlocker = () => {
        blockerSettled = true;
        resolve({ kind: "exit", exitCode: 0 });
      };
    }),
    output: () => ({ text: "", totalBytes: 0, droppedBytes: 0 }),
    outputBytes: () => ({ bytes: Buffer.alloc(0), totalBytes: 0, droppedBytes: 0 }),
    onOutput: () => () => {},
    kill: () => {},
    detachCancel: () => {},
  };
  manager.attach(convId, "task-1", blocker);

  const listeners = new Set<(chunk: string) => void>();
  let promotedText = "";
  let promotedLastOutputAt: number | undefined;
  let finishPromoted!: () => void;
  let promotedSettled = false;
  const queuedPromise = manager.enqueueQueued(convId, "task-2", () => ({
    shell: "bash",
    command: "promoted",
    rewrittenNul: false,
    get settled() {
      return promotedSettled;
    },
    ready: Promise.resolve(),
    killed: false,
    get lastOutputAt() {
      return promotedLastOutputAt;
    },
    done: new Promise((resolve) => {
      finishPromoted = () => {
        promotedSettled = true;
        resolve({ kind: "exit", exitCode: 0 });
      };
    }),
    output: () => ({
      text: promotedText,
      totalBytes: Buffer.byteLength(promotedText, "utf8"),
      droppedBytes: 0,
    }),
    outputBytes: () => {
      const bytes = Buffer.from(promotedText, "utf8");
      return { bytes, totalBytes: bytes.length, droppedBytes: 0 };
    },
    onOutput: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    kill: () => {},
    detachCancel: () => {},
  }));

  let currentTask: BackgroundTaskRecord = {
    id: "task-2",
    command: "promoted",
    status: "queued",
    startedAt: 1,
  };
  let taskListener: ((record?: BackgroundTaskRecord) => void) | undefined;
  const stream = await manager.openStream({
    conversationId: convId,
    record: currentTask,
    readTask: async () => currentTask,
    observeTask: (listener) => {
      taskListener = listener;
      return () => {
        taskListener = undefined;
      };
    },
  });
  assert.equal(stream.terminal, false);
  assert.equal(stream.snapshot.task.status, "queued");
  assert.equal(stream.snapshot.output.totalBytes, 0);

  const chunks: string[] = [];
  const statuses: BackgroundTaskRecord[] = [];
  const ended = new Promise<string>((resolve) => {
    stream.start({
      onChunk: (chunk) => chunks.push(chunk.text),
      onStatus: (task) => statuses.push(task),
      onEnd: (reason) => resolve(reason),
    });
  });

  finishBlocker();
  const started = await queuedPromise;
  assert.ok(started !== undefined);

  promotedText += "hello-after-queue\n";
  promotedLastOutputAt = 5555;
  for (const listener of listeners) listener("hello-after-queue\n");

  currentTask = { ...currentTask, status: "running", startedAt: 2 };
  taskListener?.(currentTask);

  finishPromoted();
  manager.delete(convId, "task-2");
  currentTask = {
    ...currentTask,
    status: "completed",
    exitCode: 0,
    endedAt: 3,
    lastOutputAt: promotedLastOutputAt,
  };
  taskListener?.(currentTask);

  assert.equal(await ended, "completed");
  assert.deepEqual(chunks, ["hello-after-queue\n"]);
  assert.equal(statuses[0]?.status, "running");
  assert.equal(statuses[0]?.lastOutputAt, 5555);
  assert.equal(statuses[1]?.status, "completed");
  await manager.close();
});
