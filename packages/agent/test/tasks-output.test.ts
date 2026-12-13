import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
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
  readOutputFileSlice,
  resolveTaskId,
  sliceOutputText,
  sliceRetainedOutput,
  TaskManager,
  TaskRecordDoc,
  taskStatusPhase,
  utf8TailBytes,
} from "../src/extensions/tasks/index.ts";
import { commandWithText, makeRunningCommand, withTempDir } from "./harness.ts";

test("task status predicates and describeTaskOutcome handle all 8 statuses", () => {
  for (const status of ["queued", "running", "stopping"] as const) {
    assert.equal(isTaskActiveStatus(status), true);
    assert.equal(isTaskTerminalStatus(status), false);
  }
  for (const status of ["completed", "failed", "timed_out", "cancelled", "interrupted"] as const) {
    assert.equal(isTaskActiveStatus(status), false);
    assert.equal(isTaskTerminalStatus(status), true);
  }
  const base = { id: "task-1", command: "cmd", startedAt: 1 };
  const cases: Array<[BackgroundTaskRecord, string]> = [
    [{ ...base, status: "queued" }, "queued"],
    [{ ...base, status: "running" }, "running"],
    [{ ...base, status: "stopping" }, "stopping"],
    [{ ...base, status: "completed", exitCode: 0 }, "completed with code 0"],
    [{ ...base, status: "completed" }, "completed"],
    [{ ...base, status: "failed", exitCode: 2 }, "failed with code 2"],
    [{ ...base, status: "failed", error: "boom" }, "failed: boom"],
    [{ ...base, status: "timed_out", error: "timeout:5" }, "timed out after 5s"],
    [{ ...base, status: "cancelled" }, "cancelled"],
    [{ ...base, status: "cancelled", cancelReason: "user" }, "cancelled by user"],
    [
      { ...base, status: "interrupted", error: "Interrupted by host restart" },
      "Interrupted by host restart",
    ],
  ];
  for (const [record, expected] of cases) assert.equal(describeTaskOutcome(record), expected);
});

test("resolveTaskId resolves exact, case-insensitive, prefix, suffix, ambiguous, and not_found", () => {
  const records: BackgroundTaskRecord[] = [
    { id: "task-1", command: "echo 1", status: "completed", startedAt: 1 },
    { id: "task-2", command: "echo 2", status: "running", startedAt: 2 },
    { id: "task-10", command: "echo 10", status: "running", startedAt: 3 },
  ];
  for (const [query, index] of [
    ["task-1", 0],
    ["TASK-2", 1],
    ["2", 1],
    ["10", 2],
    ["task-2", 1],
  ] as const) {
    assert.deepEqual(resolveTaskId(records, query), { kind: "match", record: records[index] });
  }
  const ambiguous = resolveTaskId(records, "1");
  assert.equal(ambiguous.kind, "ambiguous");
  if (ambiguous.kind === "ambiguous") {
    assert.deepEqual(
      ambiguous.matches.map((entry) => entry.id),
      ["task-1", "task-10"],
    );
  }
  assert.equal(resolveTaskId(records, "task-").kind, "ambiguous");
  assert.deepEqual(resolveTaskId(records, "task-99"), { kind: "not_found" });
  assert.deepEqual(resolveTaskId(records, "  "), { kind: "not_found" });
});

test("endByte backward paging walks multi-byte UTF-8 file cleanly without splitting codepoints", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "paging.log");
    await writeFile(file, `${"a".repeat(300)}€${"b".repeat(300)}`, "utf8");
    const page1 = await readOutputFileSlice(file, { mode: "tail", bytes: 301 });
    assert.deepEqual(
      [page1.fromByte, page1.endByte, page1.text, page1.truncated],
      [303, 603, "b".repeat(300), true],
    );
    const page2 = await readOutputFileSlice(file, {
      mode: "tail",
      bytes: 301,
      endByte: page1.fromByte,
    });
    assert.deepEqual([page2.fromByte, page2.endByte, page2.text], [2, 303, `${"a".repeat(298)}€`]);
    const page3 = await readOutputFileSlice(file, {
      mode: "tail",
      bytes: 301,
      endByte: page2.fromByte,
    });
    assert.deepEqual([page3.fromByte, page3.endByte, page3.text], [0, 2, "aa"]);
    const empty = await readOutputFileSlice(file, { mode: "tail", bytes: 301, endByte: 0 });
    assert.deepEqual([empty.fromByte, empty.endByte, empty.text], [0, 0, ""]);
  });
});

test("filter supports case-insensitive substrings, /regex/flags, and rejects invalid regexes", () => {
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
  assert.equal(sub.text, "3: error: failed to connect\n5: ERROR: timeout");
  assert.equal(sliceOutputText(sample, { filter: "/ERROR:/" }).matchedLines, 1);
  assert.equal(sliceOutputText(sample, { filter: "/ERROR:/" }).text, "5: ERROR: timeout");
  assert.equal(sliceOutputText(sample, { filter: "/error:/gi" }).totalMatchedLines, 2);
  assert.equal(
    sliceOutputText(sample, { filter: "/usr/bin/node" }).text,
    "4: debug: /usr/bin/node started",
  );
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
  for (const contextLines of [-1, 6, 1.5]) {
    assert.throws(
      () => sliceOutputText(lines, { filter: "hit", contextLines }),
      /Invalid contextLines/,
    );
  }
  const zeroCtx = sliceOutputText(lines, { filter: "hit", contextLines: 0 });
  assert.equal(zeroCtx.text, "2: hit A\n4: hit B\n9: hit C");
  assert.equal(zeroCtx.matchedLines, 3);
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
  await withTempDir(async (dir) => {
    const file = join(dir, "ctx.log");
    await writeFile(file, lines, "utf8");
    assert.equal(
      (await readOutputFileSlice(file, { filter: "hit", contextLines: 1 })).text,
      oneCtx.text,
    );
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
  assert.equal(tail.totalMatchedLines, 40);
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

test("readOutputFileSlice caps filtered scan at maxFilterScanBytes and sets scanTruncated", async () => {
  assert.equal(MAX_FILTER_SCAN_BYTES, 20 * 1024 * 1024);
  const cap = 128;
  await withTempDir(async (dir) => {
    const file = join(dir, "huge.log");
    const body = `HEAD_NEEDLE\n${"a".repeat(300)}\nTAIL_NEEDLE\n`;
    await writeFile(file, body, "utf8");
    const tailScan = await readOutputFileSlice(file, {
      filter: "NEEDLE",
      mode: "tail",
      maxFilterScanBytes: cap,
    });
    assert.equal(tailScan.scanTruncated, true);
    assert.equal(tailScan.truncated, true);
    assert.equal(tailScan.totalMatchedLines, 1);
    assert.ok(tailScan.text.includes("TAIL_NEEDLE"), tailScan.text);
    assert.equal(tailScan.text.includes("HEAD_NEEDLE"), false);
    assert.equal(tailScan.endByte, Buffer.byteLength(body));
    assert.equal(tailScan.endByte - tailScan.fromByte, cap);
    const headScan = await readOutputFileSlice(file, {
      filter: "NEEDLE",
      mode: "head",
      maxFilterScanBytes: cap,
    });
    assert.equal(headScan.scanTruncated, true);
    assert.equal(headScan.totalMatchedLines, 1);
    assert.ok(headScan.text.includes("HEAD_NEEDLE"), headScan.text);
    assert.equal(headScan.text.includes("TAIL_NEEDLE"), false);
    assert.equal(headScan.fromByte, 0);
    assert.equal(headScan.endByte, cap);
  });
});

test("needsDiskFallback, utf8TailBytes, taskStatusPhase, and observeConversationTask behave consistently", () => {
  const cases: Array<[Parameters<typeof needsDiskFallback>, boolean]> = [
    [[0, 1000, { mode: "head" }], false],
    [[500, 1000, { mode: "head" }], true],
    [[500, 1000, { mode: "head", sinceBytes: 500 }], false],
    [[500, 1000, { mode: "tail", bytes: 256 }], false],
    [[500, 1000, { mode: "tail", bytes: 800 }], true],
    [[500, 1000, { filter: "err" }], true],
    [[500, 1000, { mode: "tail", endByte: 400 }], true],
  ];
  for (const [args, expected] of cases) assert.equal(needsDiskFallback(...args), expected);
  const tail = utf8TailBytes(Buffer.from("abc🦀xyz", "utf8"), 5);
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
  const doc = (key: string, value: BackgroundTaskRecord) => ({
    type: "document" as const,
    kind: "change" as const,
    conversationId: 3 as ConversationId,
    version: 1,
    ops: [],
    record: {
      id: 1 as DocumentId,
      kind: TaskRecordDoc.definition.kind,
      key,
      createdAt: 1 as Seq,
      scope: { kind: "conversation" as const, conversationId: 3 as ConversationId },
      history: "latest" as const,
      fork: "initial" as const,
    },
    value,
  });
  for (const observer of observers) {
    observer.advance(
      {
        seq: 1 as Seq,
        changes: [
          doc("task-1", { id: "task-1", command: "other", status: "completed", startedAt: 1 }),
          doc("task-2", { id: "task-2", command: "target", status: "stopping", startedAt: 2 }),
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
  const blocker = makeRunningCommand({
    command: "blocker",
    get settled() {
      return blockerSettled;
    },
    done: new Promise((resolve) => {
      finishBlocker = () => {
        blockerSettled = true;
        resolve({ kind: "exit", exitCode: 0 });
      };
    }),
  });
  manager.attach(convId, "task-1", blocker);

  const listeners = new Set<(chunk: string) => void>();
  let promotedSettled = false;
  let promotedLastOutputAt: number | undefined;
  let finishPromoted!: () => void;
  const promoted = commandWithText("", {
    command: "promoted",
    get settled() {
      return promotedSettled;
    },
    get lastOutputAt() {
      return promotedLastOutputAt;
    },
    done: new Promise((resolve) => {
      finishPromoted = () => {
        promotedSettled = true;
        resolve({ kind: "exit", exitCode: 0 });
      };
    }),
    onOutput: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const queuedPromise = manager.enqueueQueued(convId, "task-2", () => promoted.running);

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
  assert.ok((await queuedPromise) !== undefined);
  promoted.appendText("hello-after-queue\n");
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
