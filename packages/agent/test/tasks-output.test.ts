import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { BackgroundTaskId } from "@eevee/protocol";
import {
  type BackgroundTaskRecord,
  describeTaskOutcome,
  notifyTaskOutput,
  type OutputReadOptions,
  openTaskStream,
  readOutputFileSlice,
  sliceOutputBytes,
  taskStatusPhase,
  utf8TailBytes,
} from "../src/extensions/tasks/index.ts";
import {
  clampReadBytes,
  TASK_READ_DEFAULT_BYTES,
  TASK_READ_MAX_BYTES,
  TASK_READ_MIN_BYTES,
} from "../src/extensions/tasks/output.ts";
import { TaskLogWriter } from "../src/extensions/tasks/shell-run.ts";
import { waitFor, withTempDir } from "./harness.ts";

test("attached output stays in memory unless spilled, and a handoff retains the prefix", async () => {
  await withTempDir(async (dir) => {
    const limits = { maxBytes: 10, maxLines: 10 };
    const short = new TaskLogWriter(join(dir, "short.log"), 20);
    short.write("short", limits);
    await short.close();
    assert.equal(existsSync(short.path), false);

    const log = new TaskLogWriter(join(dir, "spilled.log"), 12);
    log.write("before", limits);
    await log.open();
    log.write(" after!", limits);
    const status = await log.close();
    assert.equal(await readFile(log.path, "utf8"), "before after");
    assert.equal(status.logTruncated, true);

    const clipped = new TaskLogWriter(join(dir, "clipped.log"), 4);
    clipped.write("ab€", { maxBytes: 6, maxLines: 10 });
    assert.equal(clipped.status().logTruncated, true);
    assert.equal(existsSync(clipped.path), false);
    clipped.write("c", { maxBytes: 6, maxLines: 10 });
    await clipped.close();
    assert.equal(await readFile(clipped.path, "utf8"), "ab");
  });
});

test("describeTaskOutcome names every status with its exit detail", () => {
  const base = { id: BackgroundTaskId.from(1), command: "cmd", startedAt: 1 };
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
      { ...base, status: "cancelled", cancelReason: "shutdown" },
      "cancelled because Eevee shut down",
    ],
    [
      { ...base, status: "interrupted", error: "Interrupted by host restart" },
      "Interrupted by host restart",
    ],
  ];
  for (const [record, expected] of cases) assert.equal(describeTaskOutcome(record), expected);
});

function sliceOutputText(text: string, options?: OutputReadOptions) {
  const bytes = Buffer.from(text);
  return sliceOutputBytes(bytes, 0, bytes.length, options);
}

test("retained output clamps byte windows and resumes at the previous end cursor", () => {
  assert.equal(clampReadBytes(undefined), TASK_READ_DEFAULT_BYTES);
  assert.equal(clampReadBytes(Number.NaN), TASK_READ_DEFAULT_BYTES);
  assert.equal(clampReadBytes(5), TASK_READ_MIN_BYTES);
  assert.equal(clampReadBytes(100_000), TASK_READ_MAX_BYTES);
  assert.equal(clampReadBytes(1000), 1000);

  const text = "x".repeat(1000);
  assert.deepEqual(sliceOutputText(text), {
    text,
    totalBytes: 1000,
    truncated: false,
    fromByte: 0,
    endByte: 1000,
  });
  const head = sliceOutputText(text, { mode: "head", bytes: 300 });
  assert.deepEqual(
    [head.text, head.fromByte, head.endByte, head.truncated],
    ["x".repeat(300), 0, 300, true],
  );
  const tailSlice = sliceOutputText(text, { mode: "tail", bytes: 300 });
  assert.deepEqual([tailSlice.fromByte, tailSlice.endByte, tailSlice.truncated], [700, 1000, true]);

  const y = "y".repeat(600);
  const first = sliceOutputText(y, { mode: "head", bytes: 256 });
  const second = sliceOutputText(y, { mode: "tail", sinceBytes: first.endByte });
  assert.deepEqual(
    [second.fromByte, second.endByte, second.text, second.truncated],
    [256, 600, "y".repeat(344), false],
  );
  assert.deepEqual(sliceOutputText(y, { mode: "tail", sinceBytes: second.endByte }), {
    text: "",
    totalBytes: 600,
    truncated: false,
    fromByte: 600,
    endByte: 600,
  });
  assert.equal(
    sliceOutputText(y, { mode: "head", bytes: 256, sinceBytes: Number.NaN }).fromByte,
    0,
  );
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
  const retained = sliceOutputBytes(Buffer.from(many, "utf8"), 100, 100 + Buffer.byteLength(many), {
    filter: "match-",
    mode: "tail",
    bytes: 256,
  });
  assert.equal(retained.totalMatchedLines, 40);
  assert.ok(retained.text.includes("40: match-40-"));
});

test("readOutputFileSlice caps filtered scan at maxFilterScanBytes and sets scanTruncated", async () => {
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

test("100 HIT lines (9800 B) with a 256 B tail filter report 2 shown of 100 scanned matches and sinceBytes 9800 only scans later bytes", () => {
  const log = Array.from(
    { length: 100 },
    (_, i) => `HIT ${String(i).padStart(2, "0")} ${"x".repeat(90)}\n`,
  ).join("");
  assert.equal(Buffer.byteLength(log, "utf8"), 9800);

  const tail = sliceOutputText(log, { filter: "HIT", bytes: 256, mode: "tail" });
  assert.deepEqual(
    {
      fromByte: tail.fromByte,
      endByte: tail.endByte,
      totalBytes: tail.totalBytes,
      matchedLines: tail.matchedLines,
      totalMatchedLines: tail.totalMatchedLines,
      scanTruncated: tail.scanTruncated,
      truncated: tail.truncated,
    },
    {
      fromByte: 0,
      endByte: 9800,
      totalBytes: 9800,
      matchedLines: 2,
      totalMatchedLines: 100,
      scanTruncated: false,
      truncated: true,
    },
  );
  assert.ok(tail.text.includes("99: HIT 98 "), tail.text);
  assert.ok(tail.text.includes("100: HIT 99 "), tail.text);
  assert.ok(!tail.text.includes("HIT 97"), tail.text);

  const next = sliceOutputText(log, {
    filter: "HIT",
    bytes: 256,
    mode: "tail",
    sinceBytes: tail.endByte,
  });
  assert.equal(next.totalMatchedLines, 0);
  assert.equal(next.matchedLines, 0);
  assert.equal(next.fromByte, 9800);

  const partialScan = sliceOutputText(log, {
    filter: "HIT",
    bytes: 256,
    mode: "tail",
    maxFilterScanBytes: 980,
  });
  assert.equal(partialScan.scanTruncated, true);
  assert.equal(partialScan.fromByte, 8820);
  assert.equal(partialScan.endByte, 9800);
  assert.equal(partialScan.totalMatchedLines, 10);

  const unfilteredTail = sliceOutputText(log, { sinceBytes: 500, bytes: 256, mode: "tail" });
  assert.deepEqual([unfilteredTail.fromByte, unfilteredTail.endByte], [9544, 9800]);
  const unfilteredHead = sliceOutputText(log, { sinceBytes: 500, bytes: 256, mode: "head" });
  assert.deepEqual([unfilteredHead.fromByte, unfilteredHead.endByte], [500, 756]);
});

test("utf8TailBytes and taskStatusPhase behave consistently", () => {
  const tail = utf8TailBytes(Buffer.from("abc🦀xyz", "utf8"), 5);
  assert.equal(tail.text, "xyz");
  assert.equal(tail.fromByte, 7);
  assert.ok(taskStatusPhase("queued") < taskStatusPhase("running"));
  assert.ok(taskStatusPhase("running") < taskStatusPhase("stopping"));
  assert.ok(taskStatusPhase("stopping") < taskStatusPhase("completed"));
  assert.equal(taskStatusPhase("completed"), taskStatusPhase("failed"));
});

test("openTaskStream materializes a finished task from its saved log without subscribing", async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, "done.log");
    await writeFile(logPath, "done\n");
    const record: BackgroundTaskRecord = {
      id: BackgroundTaskId.from(1),
      command: "echo done",
      status: "completed",
      startedAt: 1,
      logPath,
    };
    const stream = await openTaskStream({
      conversationId: 1 as ConversationId,
      record,
      readTask: async () => record,
      observeTask: () => assert.fail("subscribed to a finished task"),
    });
    assert.equal(stream.terminal, true);
    assert.equal(stream.snapshot.output.text, "done\n");
  });
});

test("a command finishing during the initial log read cannot leave the stream open", async () => {
  const queued: BackgroundTaskRecord = {
    id: BackgroundTaskId.from(4),
    command: "echo done",
    status: "queued",
    startedAt: 1,
  };
  let current = queued;
  const stream = await openTaskStream({
    conversationId: 1 as ConversationId,
    record: queued,
    readTask: async () => current,
    observeTask: () => () => {},
    readOutput: async (task, options) => {
      current = { ...queued, status: "completed", exitCode: 0 };
      const bytes = Buffer.from(task.status === "completed" ? "done\n" : "");
      return sliceOutputBytes(bytes, 0, bytes.length, options ?? {});
    },
  });
  let ended = false;
  let output = stream.snapshot.output.text;
  try {
    stream.start({
      onChunk: (chunk) => {
        output += chunk.text;
      },
      onStatus: () => {},
      onEnd: () => {
        ended = true;
      },
    });
    await waitFor(() => ended || stream.terminal, "completion while subscribing", 1000);
    assert.equal(output, "done\n");
  } finally {
    stream.close();
  }
});

test("a queued stream catches up as soon as the command publishes its log", async () => {
  await withTempDir(async (dir) => {
    const queued: BackgroundTaskRecord = {
      id: BackgroundTaskId.from(4),
      command: "service",
      status: "queued",
      startedAt: 1,
    };
    let update: ((record?: BackgroundTaskRecord) => void) | undefined;
    const stream = await openTaskStream({
      conversationId: 1 as ConversationId,
      record: queued,
      readTask: async () => queued,
      observeTask: (listener) => {
        update = listener;
        return () => {
          update = undefined;
        };
      },
    });
    let output = "";
    try {
      stream.start({
        onChunk: (chunk) => {
          output += chunk.text;
        },
        onStatus: () => {},
        onEnd: () => {},
      });
      const logPath = join(dir, "server.log");
      await writeFile(logPath, "listening\n");
      update?.({ ...queued, status: "running", logPath });
      await waitFor(
        () => output === "listening\n",
        "first live output without another write",
        1500,
      );
    } finally {
      stream.close();
    }
  });
});

test("openTaskStream pulls new log bytes on notify and drains to terminal completion", async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, "live.log");
    await writeFile(logPath, "first\n");
    let current: BackgroundTaskRecord = {
      id: BackgroundTaskId.from(2),
      command: "emit",
      status: "running",
      startedAt: 1,
      logPath,
    };
    let observe: ((record?: BackgroundTaskRecord) => void) | undefined;
    const stream = await openTaskStream({
      conversationId: 1 as ConversationId,
      record: current,
      readTask: async () => current,
      observeTask: (listener) => {
        observe = listener;
        return () => {
          observe = undefined;
        };
      },
    });
    assert.equal(stream.terminal, false);
    assert.equal(stream.snapshot.output.text, "first\n");
    const chunks: { text: string; fromByte: number; endByte: number; totalBytes: number }[] = [];
    const statuses: string[] = [];
    const ended = new Promise<string>((resolve) => {
      stream.start({
        onChunk: (chunk) => chunks.push(chunk),
        onStatus: (task) => statuses.push(task.status),
        onEnd: (reason) => resolve(reason),
      });
    });
    await writeFile(logPath, "first\nsecond\n");
    notifyTaskOutput(logPath);
    await waitFor(() => chunks.some((c) => c.text === "second\n"), "live pull chunk");
    current = { ...current, status: "stopping" };
    observe?.(current);
    await writeFile(logPath, "first\nsecond\nthird\n");
    notifyTaskOutput(logPath);
    await waitFor(() => chunks.some((c) => c.text === "third\n"), "second live pull chunk");
    current = { ...current, status: "completed", exitCode: 0, endedAt: 3 };
    observe?.(current);
    assert.equal(await ended, "completed");
    assert.deepEqual(statuses, ["stopping", "completed"]);
    assert.equal(
      stream.snapshot.output.text + chunks.map((c) => c.text).join(""),
      "first\nsecond\nthird\n",
    );
    let expected = stream.snapshot.output.endByte;
    for (const chunk of chunks) {
      assert.equal(chunk.fromByte, expected);
      assert.equal(chunk.endByte, chunk.fromByte + Buffer.byteLength(chunk.text, "utf8"));
      expected = chunk.endByte;
    }
    stream.close();
  });
});

test("openTaskStream reports onEnd('failed', message) when the terminal drain throws", async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, "vanishing.log");
    await writeFile(logPath, "hello\n");
    let current: BackgroundTaskRecord = {
      id: BackgroundTaskId.from(3),
      command: "echo hi",
      status: "running",
      startedAt: 1,
      logPath,
    };
    let observe: ((record?: BackgroundTaskRecord) => void) | undefined;
    let reads = 0;
    const stream = await openTaskStream({
      conversationId: 1 as ConversationId,
      record: current,
      readTask: async () => current,
      observeTask: (listener) => {
        observe = listener;
        return () => {};
      },
      readOutput: async (record, opts) => {
        reads += 1;
        if (record.status === "completed") throw new Error("simulated terminal drain failure");
        return readOutputFileSlice(logPath, opts);
      },
    });
    const ended = new Promise<{ reason: string; message?: string }>((resolve) => {
      stream.start({
        onChunk: () => {},
        onStatus: () => {},
        onEnd: (reason, message) => resolve({ reason, message }),
      });
    });
    current = { ...current, status: "completed", exitCode: 0, endedAt: 2 };
    observe?.(current);
    const result = await ended;
    assert.equal(result.reason, "failed");
    assert.equal(result.message, "simulated terminal drain failure");
    assert.equal(reads, 3);
  });
});
