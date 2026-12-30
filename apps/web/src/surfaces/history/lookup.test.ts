import assert from "node:assert/strict";
import test from "node:test";
import type { EntryRecordPayload } from "@eevee/protocol";
import type { ListEntriesOptions } from "@eevee/protocol/client";
import {
  readTool,
  readToolFromResult,
  readToolRequest,
  resultInfo,
  stripThinkingBlocks,
  textParts,
} from "./lookup.ts";

const target = { conversationId: 1, entryId: 8 };
const tool = { type: "toolCall", id: "c-1", name: "read", arguments: { path: "file.ts" } };
const source: EntryRecordPayload = {
  id: 8,
  conversationId: 1,
  kind: "assistant",
  model: [{ role: "assistant", content: [{ type: "text", text: "hello" }, tool] }],
};
const result = { role: "toolResult", toolName: "read", toolCallId: "c-1", content: "output" };
const signal = new AbortController().signal;

test("Tool detail pairs the correct call, skips other conversations, and stops before a reused ID on the next turn", async () => {
  const other = { ...source, id: 9, conversationId: 2, model: [result] };
  const response = { ...source, id: 10, model: [result] };
  const found = await readTool(
    async (query) => ({ entries: query.maxEntryId ? [source] : [other, response] }),
    target,
    tool.id,
    signal,
  );
  assert.deepEqual(found?.result?.message, result);
  assert.equal(found?.result?.entryId, 10);
  assert.equal(found?.result?.modelIndex, 0);
  assert.equal(found?.entryId, 8);
  assert.equal(found?.modelIndex, 0);
  assert.deepEqual(found?.rawCall, tool);
  assert.equal(found?.tool.arguments.path, "file.ts");
  const stale = await readTool(
    async (query) => ({ entries: query.maxEntryId ? [source] : [{ ...source, id: 9 }, response] }),
    target,
    tool.id,
    signal,
  );
  assert.equal(stale?.result, undefined);
  assert.equal(
    await readTool(async () => ({ entries: [other] }), target, tool.id, signal),
    undefined,
  );
});

test("Tool detail handles inline results without additional requests and caps scanning", async () => {
  let count = 0;
  const inline = { ...source, model: [...(source.model ?? []), result] };
  const found = await readTool(
    async () => {
      count++;
      return { entries: [inline] };
    },
    target,
    tool.id,
    signal,
  );
  assert.equal(count, 1);
  assert.deepEqual(found?.result?.message, result);
  assert.equal(found?.result?.modelIndex, 1);
  assert.equal(found?.result?.entryId, target.entryId);
  const pending = await readTool(
    async (query) => {
      count++;
      return query.maxEntryId ? { entries: [source] } : { entries: [], nextCursor: "more" };
    },
    target,
    tool.id,
    signal,
  );
  assert.equal(count, 4);
  assert.equal(pending?.next, "more");
  const completed = await readTool(
    async (params) => {
      assert.equal(params.cursor, "more");
      return {
        entries: [
          {
            ...source,
            id: 15,
            model: [{ role: "toolResult", toolCallId: "wrong" }, result],
            data: { diagnostics: [{ code: "truncated" }] },
          },
        ],
      };
    },
    target,
    tool.id,
    signal,
    pending,
  );
  assert.equal(completed?.result?.entryId, 15);
  assert.equal(completed?.result?.modelIndex, 1);
  assert.deepEqual(completed?.result?.diagnostics, [{ code: "truncated" }]);
});

test("Tool evidence distinguishes backend truncation from local pagination and retains explicit output paths", () => {
  const info = resultInfo({
    message: {
      ...result,
      details: { exitCode: 1, fullOutputPath: "output.txt", truncation: { truncated: true } },
    },
    entryId: 10,
    modelIndex: 0,
  });
  assert.equal(info.path, "output.txt");
  assert.equal(info.exitCode, 1);
  assert.equal(info.partial, true);
  assert.equal(
    resultInfo({ message: { ...result, content: "x".repeat(150000) }, entryId: 10, modelIndex: 0 })
      .partial,
    false,
  );
  assert.equal(
    resultInfo({
      message: result,
      entryId: 10,
      modelIndex: 0,
      diagnostics: [{ code: "result_limit" }],
    }).partial,
    true,
  );
});

test("Long tool text pages are lossless and never split a supplementary character", () => {
  const text = "abc😃\nxyz中文".repeat(16);
  const parts = textParts(text, 4);
  assert.equal(parts.join(""), text);
  assert.ok(parts.every((item) => item.isWellFormed()));
});

function makePagedReader(entries: EntryRecordPayload[], log?: ListEntriesOptions[]) {
  return async (options: ListEntriesOptions) => {
    log?.push(options);
    options.signal?.throwIfAborted();
    const order = options.order ?? "descending";
    const after = options.cursor === undefined ? undefined : Number(options.cursor);
    const matched = entries
      .filter((entry) => {
        if (options.minEntryId !== undefined && entry.id < options.minEntryId) return false;
        if (options.maxEntryId !== undefined && entry.id > options.maxEntryId) return false;
        if (after !== undefined && order === "descending" && entry.id >= after) return false;
        if (after !== undefined && order !== "descending" && entry.id <= after) return false;
        return true;
      })
      .sort((a, b) => (order === "descending" ? b.id - a.id : a.id - b.id));
    const limit = options.limit ?? 50;
    const slice = matched.slice(0, limit);
    return {
      entries: slice,
      ...(matched.length > limit && slice.length ? { nextCursor: String(slice.at(-1)?.id) } : {}),
    };
  };
}

function toolEntry(id: number, callId: string, name = "bash", extraBlocks: unknown[] = []) {
  return {
    id,
    conversationId: 1,
    kind: "pi.message",
    model: [
      {
        role: "assistant",
        content: [
          ...extraBlocks,
          { type: "toolCall", id: callId, name, arguments: { command: `run-${id}` } },
        ],
      },
    ],
  } as EntryRecordPayload;
}

function resultEntry(
  id: number,
  callId: string,
  content: string,
  toolName = "bash",
  details?: Record<string, unknown>,
) {
  return {
    id,
    conversationId: 1,
    kind: "pi.message",
    model: [{ role: "toolResult", toolCallId: callId, toolName, content, details }],
    data: { diagnostics: [{ code: "lines_truncated" }] },
  } as EntryRecordPayload;
}

function noiseEntry(id: number) {
  return resultEntry(id, `noise-${id}`, `noise output ${id}`, "bash");
}

test("readToolFromResult scans backwards in bounded pages, ignores foreign calls and attaches the exact result", async () => {
  const sentinel = "PRIVATE_THINKING_DO_NOT_EXPOSE";
  const foreignCall = {
    ...toolEntry(60, "c-orphan", "bash"),
    conversationId: 2,
  } as EntryRecordPayload;
  const entries = [
    toolEntry(40, "c-orphan", "bash", [{ type: "thinking", thinking: sentinel }]),
    ...Array.from({ length: 34 }, (_, i) => noiseEntry(41 + i)),
    foreignCall,
    resultEntry(75, "c-orphan", "final output", "bash", { exitCode: 0 }),
    toolEntry(80, "c-orphan", "bash"),
  ];
  const log: ListEntriesOptions[] = [];
  const read = makePagedReader(entries, log);
  const found = await readToolFromResult(
    read,
    { conversationId: 1, entryId: 75 },
    "c-orphan",
    signal,
  );
  assert.ok(found);
  assert.equal(found.entryId, 40);
  assert.equal(found.result?.entryId, 75);
  assert.equal(found.next, undefined);
  assert.deepEqual(found.result?.diagnostics, [{ code: "lines_truncated" }]);
  assert.equal(resultInfo(found.result).partial, true);
  assert.equal(resultInfo(found.result).exitCode, 0);
  assert.ok(log.length <= 5);
  const raw = JSON.stringify({ call: found.rawCall, result: found.result?.message });
  assert.ok(!raw.includes(sentinel));
});

test("readToolFromResult reports missing explicitly and never scans beyond its bounded window", async () => {
  const orphanLog: ListEntriesOptions[] = [];
  const orphanEntries = [
    ...Array.from({ length: 100 }, (_, i) => noiseEntry(10 + i)),
    resultEntry(120, "c-ghost", "orphan result"),
  ];
  const ghost = await readToolFromResult(
    makePagedReader(orphanEntries, orphanLog),
    { conversationId: 1, entryId: 120 },
    "c-ghost",
    signal,
  );
  assert.equal(ghost, undefined);
  assert.equal(orphanLog.length, 5);

  const farLog: ListEntriesOptions[] = [];
  const farEntries = [
    toolEntry(10, "c-far"),
    ...Array.from({ length: 100 }, (_, i) => noiseEntry(11 + i)),
    resultEntry(111, "c-far", "far result"),
  ];
  const far = await readToolFromResult(
    makePagedReader(farEntries, farLog),
    { conversationId: 1, entryId: 111 },
    "c-far",
    signal,
  );
  assert.equal(far, undefined);
  assert.equal(farLog.length, 5);

  const mismatchLog: ListEntriesOptions[] = [];
  const mismatch = await readToolFromResult(
    makePagedReader(
      [toolEntry(40, "c-name", "bash"), resultEntry(41, "c-name", "out", "read")],
      mismatchLog,
    ),
    { conversationId: 1, entryId: 41 },
    "c-name",
    signal,
  );
  assert.equal(mismatch, undefined);
  assert.ok(mismatchLog.length <= 2);

  const absentLog: ListEntriesOptions[] = [];
  const absent = await readToolFromResult(
    makePagedReader([resultEntry(41, "c-other", "out")], absentLog),
    { conversationId: 1, entryId: 41 },
    "c-not-in-entry",
    signal,
  );
  assert.equal(absent, undefined);
  assert.equal(absentLog.length, 1);

  const abortedLog: ListEntriesOptions[] = [];
  await assert.rejects(
    readToolFromResult(
      makePagedReader([resultEntry(41, "c-abort", "out")], abortedLog),
      { conversationId: 1, entryId: 41 },
      "c-abort",
      AbortSignal.abort(),
    ),
    (error: unknown) => (error as Error).name === "AbortError",
  );
  assert.equal(abortedLog.length, 0);
});

test("readToolRequest verifies callEntryId, pairs known result hints and recovers from result-only hints", async () => {
  const entries = [
    toolEntry(40, "c-main"),
    ...Array.from({ length: 20 }, (_, i) => noiseEntry(41 + i)),
    resultEntry(61, "c-main", "main output", "bash", { exitCode: 0 }),
  ];
  const read = makePagedReader(entries);

  const direct = await readToolRequest(
    read,
    { conversationId: 1, toolCallId: "c-main", callEntryId: 40, resultEntryId: 61 },
    signal,
  );
  assert.equal(direct?.entryId, 40);
  assert.equal(direct?.result?.entryId, 61);
  assert.equal(direct?.next, undefined);

  const resultOnlyHint = await readToolRequest(
    read,
    { conversationId: 1, toolCallId: "c-main", callEntryId: 61, resultEntryId: 61 },
    signal,
  );
  assert.equal(resultOnlyHint?.entryId, 40);
  assert.equal(resultOnlyHint?.result?.entryId, 61);

  const resultOnly = await readToolRequest(
    read,
    { conversationId: 1, toolCallId: "c-main", resultEntryId: 61 },
    signal,
  );
  assert.equal(resultOnly?.entryId, 40);
  assert.equal(resultOnly?.result?.entryId, 61);

  const progressiveEntries = [
    toolEntry(40, "c-prog"),
    ...Array.from({ length: 13 }, (_, i) => noiseEntry(41 + i)),
    resultEntry(54, "c-prog", "progressive output"),
  ];
  const progressive = await readToolRequest(
    makePagedReader(progressiveEntries),
    { conversationId: 1, toolCallId: "c-prog", callEntryId: 40 },
    signal,
  );
  assert.ok(progressive?.next && !progressive.result);
  const continued = await readToolRequest(
    makePagedReader(progressiveEntries),
    { conversationId: 1, toolCallId: "c-prog", callEntryId: 40 },
    signal,
    progressive,
  );
  assert.equal(continued?.result?.entryId, 54);

  const unknown = await readToolRequest(
    read,
    { conversationId: 1, toolCallId: "c-missing", callEntryId: 40, resultEntryId: 999 },
    signal,
  );
  assert.equal(unknown, undefined);
});

test("stripThinkingBlocks removes reasoning blocks at any depth while preserving tool data", () => {
  const input = {
    content: [
      { type: "thinking", thinking: "TOP_SECRET", signature: "sig" },
      { type: "text", text: "keep me" },
      {
        type: "toolResult",
        nested: [{ type: "thinking", thinking: "NESTED_SECRET" }, { value: 7 }],
      },
    ],
    metadata: { type: "object", thinking: "user-authored-value" },
  };
  const cleaned = stripThinkingBlocks(input);
  const text = JSON.stringify(cleaned);
  assert.ok(!text.includes("TOP_SECRET"));
  assert.ok(!text.includes("NESTED_SECRET"));
  assert.ok(!text.includes("sig"));
  assert.equal(
    (cleaned as { metadata: { thinking: string } }).metadata.thinking,
    "user-authored-value",
  );
  const content = (cleaned as { content: Record<string, unknown>[] }).content;
  assert.equal(content.length, 2);
  assert.deepEqual(content[1]?.nested, [{ value: 7 }]);
});
