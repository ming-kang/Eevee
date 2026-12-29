import assert from "node:assert/strict";
import test from "node:test";
import {
  type EntryModelMessagePayload,
  type EntryRecordPayload,
  formatCompaction,
} from "@eevee/protocol";
import type { ListEntriesOptions } from "@eevee/protocol/client";
import { historyHits, historyTerms, missingHistoryTerms } from "./history-matches-view.ts";
import { loadHistorySummary } from "./history-summary-lookup.ts";
import {
  formatToolArguments,
  historyToolInput,
  loadHistoryToolLookupBatch,
  textPageRanges,
  toolFullOutputPath,
} from "./history-tool-lookup.ts";
import type { ReadEntries as ReadHistoryEntries } from "./transcript-history.ts";

function entry(
  id: number,
  kind: string,
  model: EntryModelMessagePayload[],
  extra: Partial<EntryRecordPayload> = {},
): EntryRecordPayload {
  return { id, conversationId: 1, kind, model, ...extra };
}

function assistantEntry(
  id: number,
  calls: { id: string; name: string; arguments: Record<string, unknown> }[],
  extra: { thinking?: string; errorMessage?: string; timestamp?: number } = {},
): EntryRecordPayload {
  const content: unknown[] = extra.thinking ? [{ type: "thinking", thinking: extra.thinking }] : [];
  for (const call of calls) {
    content.push({ type: "toolCall", id: call.id, name: call.name, arguments: call.arguments });
  }
  return entry(id, "pi.assistant", [
    {
      role: "assistant",
      content,
      timestamp: extra.timestamp ?? 1_000,
      ...(extra.errorMessage ? { errorMessage: extra.errorMessage } : {}),
    },
  ]);
}

function resultEntry(
  id: number,
  callId: string,
  name: string,
  text: string,
  options: {
    isError?: boolean;
    durationMs?: number;
    timestamp?: number;
    details?: unknown;
    diagnostics?: { severity: "error" | "warn" | "info"; message: string }[];
    content?: unknown[];
  } = {},
): EntryRecordPayload {
  return entry(
    id,
    "pi.tool-result",
    [
      {
        role: "toolResult",
        toolCallId: callId,
        toolName: name,
        content: options.content ?? (text ? [{ type: "text", text }] : []),
        isError: options.isError ?? false,
        ...(options.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
        ...(options.timestamp !== undefined ? { timestamp: options.timestamp } : {}),
        ...(options.details !== undefined ? { details: options.details } : {}),
      },
    ],
    options.diagnostics ? { data: { diagnostics: options.diagnostics } } : {},
  );
}

function fakeReader(source: readonly EntryRecordPayload[], calls: ListEntriesOptions[] = []) {
  const sorted = [...source].sort((a, b) => a.id - b.id);
  const read: ReadHistoryEntries = async (options) => {
    calls.push(options);
    let min = options.minEntryId ?? Number.NEGATIVE_INFINITY;
    let max = options.maxEntryId ?? Number.POSITIVE_INFINITY;
    const cursorMatch = /^(?:cursor:)?([ad]):(\d+)$/.exec(options.cursor ?? "");
    if (cursorMatch?.[1] === "a") min = Math.max(min, Number(cursorMatch[2]) + 1);
    if (cursorMatch?.[1] === "d") max = Math.min(max, Number(cursorMatch[2]) - 1);
    const filtered = sorted.filter((item) => item.id >= min && item.id <= max);
    const ordered = options.order === "descending" ? filtered.reverse() : filtered;
    const limit = options.limit ?? 50;
    const page = ordered.slice(0, limit);
    const last = page.at(-1);
    const more = ordered.length > page.length && last !== undefined;
    return {
      entries: page,
      ...(more && last
        ? { nextCursor: `cursor:${options.order === "descending" ? "d" : "a"}:${last.id}` }
        : {}),
    };
  };
  return { read, calls };
}

test("tool hits prefer the specific deep term over a common prefix, without fuzzy highlights", () => {
  const query = 'a UNIQUE "two words"';
  const text = `a ${"more ".repeat(1200)}unique. Two WORDS.`;
  const { hits, best } = historyHits(text, query);
  assert.deepEqual(
    hits.map((hit) => text.slice(hit.start, hit.end)),
    ["a", "unique", "Two WORDS"],
  );
  assert.equal(best?.start, text.indexOf("Two"));
  assert.deepEqual(historyHits("a-b-c, two separate words", 'abc "two words"').hits, []);
});

test("tool sections expose only missing exact hits across input, output and arguments", () => {
  const terms = historyTerms("a path REPORT tag");
  const absent = missingHistoryTerms(terms, ["a path", "report ready"]);
  assert.deepEqual(absent, ["tag"]);
  assert.deepEqual(missingHistoryTerms(absent, ["TAG", "another argument"]), []);
  assert.equal(historyHits("a path and a report", "a path REPORT tag").best?.start, 13);
});

test("history and transcript retain the same tool anchor for a multi-message entry", async () => {
  const target = assistantEntry(4, [{ id: "check", name: "bash", arguments: { command: "ls" } }]);
  target.model?.unshift({ role: "user", content: "Read this folder" });
  const result = resultEntry(5, "check", "bash", "ok");
  const { step } = await loadHistoryToolLookupBatch(
    fakeReader([target, result]).read,
    { entryId: 4, callId: "check" },
    new AbortController().signal,
  );
  assert.equal(step?.entryKey, "4:1");
});

test("a Worker call never picks up a Router result with the same call id", async () => {
  const worker = {
    ...assistantEntry(10, [{ id: "check", name: "bash", arguments: {} }]),
    conversationId: 7,
  };
  const routerResult = resultEntry(11, "check", "bash", "unrelated");
  const workerResult = { ...resultEntry(12, "check", "bash", "worker"), conversationId: 7 };
  const { current } = await runUntilDone(
    fakeReader([worker, routerResult, workerResult]).read,
    { entryId: 10, callId: "check" },
    new AbortController().signal,
  );
  assert.equal(current.step?.output, "worker");
});

test("parallel calls match by toolCallId and read one target plus a parallel-sized page", async () => {
  const source = [
    assistantEntry(10, [
      { id: "call-a", name: "bash", arguments: { command: "slow" } },
      { id: "call-b", name: "bash", arguments: { command: "fail" } },
      { id: "call-c", name: "read", arguments: { path: "a.ts" } },
    ]),
    resultEntry(11, "call-c", "read", "file text"),
    resultEntry(12, "call-b", "bash", "boom", {
      isError: true,
      details: { exitCode: 1 },
      diagnostics: [{ severity: "error", message: "exit 1" }],
    }),
  ];
  const calls: ListEntriesOptions[] = [];
  const lookup = await loadHistoryToolLookupBatch(
    fakeReader(source, calls).read,
    { entryId: 10, callId: "call-b" },
    new AbortController().signal,
  );
  assert.deepEqual(
    calls.map((options) => [options.minEntryId, options.maxEntryId, options.limit, options.order]),
    [
      [10, 10, 1, "ascending"],
      [11, undefined, 3, "ascending"],
    ],
  );
  assert.equal(lookup.hasResult, true);
  assert.equal(lookup.step?.status, "failed");
  assert.equal(lookup.step?.output, "boom");
  assert.deepEqual(lookup.step?.args, { command: "fail" });
  assert.equal(lookup.step?.diagnostics?.[0]?.message, "exit 1");
  assert.equal(lookup.nextCursor, undefined);

  const oneCall = assistantEntry(20, [{ id: "only", name: "ls", arguments: {} }]);
  const manyCalls = assistantEntry(
    30,
    Array.from({ length: 20 }, (_, index) => ({ id: `c${index}`, name: "ls", arguments: {} })),
  );
  const sized = fakeReader([oneCall, manyCalls]).read;
  const one = await loadHistoryToolLookupBatch(
    sized,
    { entryId: 20, callId: "only" },
    new AbortController().signal,
  );
  const many = await loadHistoryToolLookupBatch(
    sized,
    { entryId: 30, callId: "c3" },
    new AbortController().signal,
  );
  assert.equal(one.call?.pageSize, 1);
  assert.equal(many.call?.pageSize, 8);
});

async function runUntilDone(
  read: ReadHistoryEntries,
  query: { entryId: number; callId: string },
  signal: AbortSignal,
  maxBatches = 30,
) {
  let current = await loadHistoryToolLookupBatch(read, query, signal);
  let count = 1;
  while (!current.hasResult && current.nextCursor && count < maxBatches) {
    current = await loadHistoryToolLookupBatch(
      read,
      { ...query, cursor: current.nextCursor, call: current.call },
      signal,
    );
    count++;
  }
  return { current, count };
}

test("stops at the next assistant or user turn without matching and skips notices", async () => {
  for (const boundary of [
    entry(2, "pi.user", [{ role: "user", content: "next prompt" }]),
    assistantEntry(2, [{ id: "next-call", name: "read", arguments: {} }]),
  ]) {
    const source = [
      assistantEntry(1, [{ id: "mine", name: "bash", arguments: {} }]),
      boundary,
      resultEntry(3, "mine", "bash", "too late"),
    ];
    const calls: ListEntriesOptions[] = [];
    const lookup = await loadHistoryToolLookupBatch(
      fakeReader(source, calls).read,
      { entryId: 1, callId: "mine" },
      new AbortController().signal,
    );
    assert.equal(lookup.hasResult, false);
    assert.equal(lookup.nextCursor, undefined);
    assert.equal(lookup.step?.status, "unpaired");
    assert.equal(calls.length, 2);
  }

  const withNotice = [
    assistantEntry(1, [{ id: "mine", name: "bash", arguments: {} }]),
    entry(2, "eevee.notice", [{ role: "user", content: "background notice" }]),
    entry(3, "eevee.task-notification", [{ role: "user", content: "task notice" }]),
    resultEntry(4, "mine", "bash", "after notices"),
  ];
  const { current: continued } = await runUntilDone(
    fakeReader(withNotice).read,
    { entryId: 1, callId: "mine" },
    new AbortController().signal,
  );
  assert.equal(continued.step?.output, "after notices");
});

test("bounded lookahead exposes nextCursor and continuation fetches one small page without re-reading target", async () => {
  const source: EntryRecordPayload[] = [
    assistantEntry(3, [{ id: "late", name: "bash", arguments: {} }]),
  ];
  for (let id = 4; id <= 20; id++) {
    source.push(entry(id, "pi.compaction", []));
  }
  source.push(resultEntry(21, "late", "bash", "found on page 3"));
  const calls: ListEntriesOptions[] = [];
  const read = fakeReader(source, calls).read;
  const signal = new AbortController().signal;

  const first = await loadHistoryToolLookupBatch(read, { entryId: 3, callId: "late" }, signal);
  assert.equal(first.call?.pageSize, 1);
  assert.equal(first.hasResult, false);
  assert.ok(first.nextCursor);

  calls.length = 0;
  const traced = await runUntilDone(read, { entryId: 3, callId: "late" }, signal);
  assert.equal(traced.current.step?.output, "found on page 3");
  assert.equal(traced.current.nextCursor, undefined);
  assert.equal(traced.count, 3);
  assert.equal(calls.filter((options) => options.maxEntryId === 3).length, 1);
  assert.deepEqual(
    calls.slice(2).map((request) => request.cursor),
    ["cursor:a:4", "cursor:a:12", "cursor:a:20"],
  );
});

test("missing call in target entry does not scan other entries", async () => {
  const source = [
    resultEntry(9, "missing", "bash", "result only"),
    assistantEntry(10, [{ id: "other", name: "bash", arguments: {} }]),
  ];
  const calls: ListEntriesOptions[] = [];
  const lookup = await loadHistoryToolLookupBatch(
    fakeReader(source, calls).read,
    { entryId: 9, callId: "missing" },
    new AbortController().signal,
  );
  assert.equal(lookup.call, undefined);
  assert.equal(lookup.nextCursor, undefined);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0]?.minEntryId, calls[0]?.maxEntryId], [9, 9]);
});

test("unfinished error context, duration fallback, images, and codemode details", async () => {
  const aborted = assistantEntry(
    50,
    [
      { id: "err", name: "bash", arguments: { command: "x" } },
      { id: "cm", name: "codemode", arguments: { code: "return 1" } },
    ],
    { errorMessage: "Stream failed", timestamp: 1_000, thinking: "private reasoning" },
  );
  const signal = new AbortController().signal;
  const errLookup = await loadHistoryToolLookupBatch(
    fakeReader([aborted]).read,
    { entryId: 50, callId: "err" },
    signal,
  );
  assert.equal(errLookup.step?.status, "failed");
  assert.equal(errLookup.call?.error, "Stream failed");
  assert.equal(errLookup.step?.output, "");

  const withResult = [
    aborted,
    resultEntry(51, "cm", "codemode", "done", {
      timestamp: 1_250,
      details: {
        fullOutputPath: "/tmp/full.log",
        calls: [{ id: 1, name: "read", args: "{}", status: "ok", subject: { path: "a" } }],
      },
    }),
  ];
  const cm = await loadHistoryToolLookupBatch(
    fakeReader(withResult).read,
    { entryId: 50, callId: "cm" },
    signal,
  );
  assert.equal(cm.step?.durationMs, 250);
  assert.equal(cm.step?.children?.length, 1);
  assert.equal(toolFullOutputPath(cm.step?.details), "/tmp/full.log");
  assert.equal(JSON.stringify(cm.step?.args).includes("private reasoning"), false);

  const imageCall = assistantEntry(60, [{ id: "img", name: "read", arguments: { path: "x.png" } }]);
  const imageResult = resultEntry(61, "img", "read", "", {
    content: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }],
  });
  const img = await loadHistoryToolLookupBatch(
    fakeReader([imageCall, imageResult]).read,
    { entryId: 60, callId: "img" },
    signal,
  );
  assert.deepEqual(img.step?.images, [{ mimeType: "image/png", data: "aGVsbG8=" }]);
});

test("signal.throwIfAborted stops before reads and between target and page fetches", async () => {
  const source = [assistantEntry(1, [{ id: "a", name: "bash", arguments: {} }])];
  const preAborted = new AbortController();
  preAborted.abort();
  const { read, calls } = fakeReader(source);
  await assert.rejects(
    loadHistoryToolLookupBatch(read, { entryId: 1, callId: "a" }, preAborted.signal),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  assert.equal(calls.length, 0);

  const mid = new AbortController();
  const midCalls: ListEntriesOptions[] = [];
  const countingRead: ReadHistoryEntries = async (options) => {
    midCalls.push(options);
    mid.abort();
    return { entries: options.minEntryId === 1 ? source : [] };
  };
  await assert.rejects(
    loadHistoryToolLookupBatch(countingRead, { entryId: 1, callId: "a" }, mid.signal),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  assert.equal(midCalls.length, 1);
});

test("textPageRanges and formatToolArguments handle boundaries and non-JSON values", () => {
  const exactEmoji = `${"x".repeat(255)}😀`;
  const emojiRanges = textPageRanges(exactEmoji, 256);
  assert.equal(emojiRanges[0]?.end, 257);
  assert.equal(
    emojiRanges.map((range) => exactEmoji.slice(range.start, range.end)).join(""),
    exactEmoji,
  );
  assert.deepEqual(textPageRanges(""), [{ start: 0, end: 0 }]);

  assert.equal(formatToolArguments({ path: "a.ts" }), '{\n  "path": "a.ts"\n}');
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.equal(formatToolArguments(circular), "[object Object]");
});

test("history keeps the exact long Worker prompt, message, command and script apart from JSON arguments", async () => {
  const text = `开头 “quoted”\r\n${"一行内容 🌕\\\n".repeat(4900)}末行不可丢失。\n`;
  for (const [name, args] of [
    ["worker", { action: "start", prompt: text, title: "Check" }],
    ["worker", { action: "send", message: text, workerId: "w-3" }],
    ["message_router", { message: text }],
    ["bash", { command: text }],
    ["powershell", { command: text }],
    ["codemode", { code: text }],
    ["write", { content: text, path: "abc.md" }],
  ] as const) {
    const { step } = await loadHistoryToolLookupBatch(
      fakeReader([assistantEntry(5, [{ id: "call", name, arguments: args }])]).read,
      { entryId: 5, callId: "call" },
      new AbortController().signal,
    );
    assert.ok(step);
    const input = historyToolInput(step);
    assert.equal(input?.text, text, name);
    assert.ok(input);
    assert.equal(input.prose, name === "worker" || name === "message_router");
    const pieces = textPageRanges(input.text).map(({ start, end }) => input.text.slice(start, end));
    assert.ok(pieces.length > 1 && pieces.every((part) => part.isWellFormed()));
    assert.equal(pieces.join(""), text);
  }
});

test("summary detail reads only the precise compaction and preserves structured snapshots", async () => {
  const body = formatCompaction("Main **recap**", ['<ticket id="t-7">Review replies</ticket>']);
  const original = entry(7, "pi.compaction", [{ role: "user", content: body }]);
  const signal = new AbortController().signal;
  const { read, calls } = fakeReader([original]);
  const item = await loadHistorySummary(read, 7, 1, signal);
  assert.equal(item?.key, "7:0");
  assert.equal(item?.text, "Main **recap**");
  assert.deepEqual(item?.sections, [{ kind: "ticket", ticketId: "t-7", text: "Review replies" }]);
  assert.deepEqual(calls, [{ minEntryId: 7, maxEntryId: 7, order: "ascending", limit: 1, signal }]);
  assert.equal(await loadHistorySummary(read, 7, 2, signal), undefined);
  assert.equal(
    await loadHistorySummary(async () => ({ entries: [original] }), 8, 1, signal),
    undefined,
  );
  assert.equal(
    await loadHistorySummary(fakeReader([{ ...original, kind: "pi.user" }]).read, 7, 1, signal),
    undefined,
  );
  const stop = new AbortController();
  await assert.rejects(
    loadHistorySummary(
      async () => {
        stop.abort();
        return { entries: [original] };
      },
      7,
      1,
      stop.signal,
    ),
    { name: "AbortError" },
  );
});

test("a history lookup checks conversation and call identity before returning content or results", async () => {
  const target = assistantEntry(10, [{ id: "call", name: "bash", arguments: { command: "pwd" } }]);
  const wrong = resultEntry(11, "call", "read", "unrelated result");
  const signal = new AbortController().signal;
  const { read, calls } = fakeReader([target, wrong]);
  const query = { entryId: 10, callId: "call", conversationId: 1 };
  assert.equal(
    (await loadHistoryToolLookupBatch(read, { ...query, conversationId: 2 }, signal)).call,
    undefined,
  );
  assert.equal(calls.length, 1);
  const { call, hasResult } = await loadHistoryToolLookupBatch(read, query, signal);
  assert.ok(call);
  assert.equal(hasResult, false);
  assert.equal(
    (await loadHistoryToolLookupBatch(read, { ...query, entryId: 11, call }, signal)).call,
    undefined,
  );
});

test("a dispatch between a Worker message and its receipt gets one bounded follow-up, without polling", async () => {
  const target = assistantEntry(10, [
    {
      id: "send",
      name: "worker",
      arguments: { action: "send", message: "Review", workerId: "w-9" },
    },
  ]);
  const dispatch = entry(11, "eevee.router-dispatch", []);
  const receipt = resultEntry(12, "send", "worker", "Sent to w-9");
  const query = { entryId: 10, callId: "send", conversationId: 1 };
  const signal = new AbortController().signal;
  const completed = fakeReader([target, dispatch, receipt]);
  const lookup = await loadHistoryToolLookupBatch(completed.read, query, signal);
  assert.equal(lookup.step?.output, "Sent to w-9");
  assert.equal(lookup.hasResult, true);
  assert.deepEqual(
    completed.calls.map((request) => request.limit),
    [1, 1, 8],
  );
  const latest = fakeReader([target, dispatch]);
  const open = await loadHistoryToolLookupBatch(latest.read, query, signal);
  assert.equal(open.hasResult, false);
  assert.equal(open.nextCursor, undefined);
  assert.equal(open.step?.status, "unpaired");
  assert.equal(latest.calls.length, 2);
});
