import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  AssistantMessage,
  Message,
  SystemMessage,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import { CompactionEntry, type EntryId, type EntryRecord } from "@earendil-works/pi-durable";
import {
  canMerge,
  clipMiddle,
  compactionBudget,
  composeView,
  covers,
  effectiveContextTokens,
  endOf,
  estimateTokens,
  fitTokens,
  fold,
  fourWayChildren,
  fourWayParentOf,
  isLeftHalf,
  isSummarySpan,
  isVirtualSpan,
  type Leaf,
  labelOf,
  leafOf,
  leafPreview,
  leafSpan,
  lineOf,
  type MemoryViewStore,
  maximalSpans,
  mergeDue,
  oneLine,
  PENDING_LINE,
  parentOf,
  parseLabel,
  parseMemorySpans,
  partnerOf,
  proseOf,
  recallBudget,
  type Span,
  sourceOf,
  spanAt,
  spanText,
  splitSpan,
  turnCalls,
} from "../src/index.ts";

import { type LeafFieldKind, LeafProjector } from "../src/leaf.ts";
import { searchLeaves } from "../src/search.ts";

function makeEntry(
  id: number,
  kind: string,
  model?: readonly Message[],
  head?: number,
): EntryRecord {
  return {
    id: id as EntryId,
    conversationId: 1 as EntryRecord["conversationId"],
    kind,
    ...(model === undefined ? {} : { model }),
    ...(head === undefined ? {} : { head: head as EntryId }),
    createdAt: id,
  } as EntryRecord;
}

function userMsg(content: UserMessage["content"], timestamp = 1_700_000_000_000): UserMessage {
  return { role: "user", content, timestamp };
}

function assistantMsg(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
  timestamp = 1_700_000_000_100,
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "faux",
    provider: "faux",
    model: "faux-1",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp,
  };
}

function toolResultMsg(
  toolName: string,
  content: ToolResultMessage["content"],
  isError = false,
  timestamp = 1_700_000_000_200,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: "tc-1",
    toolName,
    content,
    isError,
    timestamp,
  };
}

function systemMsg(prompt: string): SystemMessage {
  return { role: "system", content: "", sections: { base: prompt }, timestamp: 1 };
}

function fakeViewStore(options: { leaves: Leaf[]; nodes: Map<string, string> }): MemoryViewStore {
  return {
    leafCount: () => options.leaves.length,
    leaf: (index) => options.leaves[index],
    leavesBefore: (entry) => options.leaves.filter((leaf) => leaf.entry < entry).length,
    node: (span) => options.nodes.get(labelOf(span)),
  };
}

test("spanAt, parseLabel, and geometry helpers validate spans and compute parent, partner, split, and due", () => {
  assert.deepEqual(spanAt(0, 1), { start: 0, size: 1 });
  assert.deepEqual(spanAt(4, 4), { start: 4, size: 4 });
  assert.deepEqual(spanAt(8, 8), { start: 8, size: 8 });

  assert.equal(spanAt(-1, 1), undefined);
  assert.equal(spanAt(0, 0), undefined);
  assert.equal(spanAt(0, 3), undefined);
  assert.equal(spanAt(2, 4), undefined);
  assert.equal(spanAt(1.5, 1), undefined);
  assert.equal(spanAt(0, Number.MAX_SAFE_INTEGER), undefined);
  assert.equal(spanAt(Number.MAX_SAFE_INTEGER, 1), undefined);

  assert.deepEqual(parseLabel("0+1"), { start: 0, size: 1 });
  assert.deepEqual(parseLabel("4+4"), { start: 4, size: 4 });
  assert.equal(parseLabel("00+1"), undefined);
  assert.equal(parseLabel("0+01"), undefined);
  assert.equal(parseLabel("-1+1"), undefined);
  assert.equal(parseLabel("2+4"), undefined);
  assert.equal(parseLabel("0+3"), undefined);
  assert.equal(parseLabel("9007199254740992+1"), undefined);
  assert.equal(parseLabel(" 0+1"), undefined);

  const rightHalf: Span = { start: 4, size: 4 };
  const leftHalf: Span = { start: 0, size: 4 };
  assert.equal(endOf(rightHalf), 8);
  assert.equal(labelOf(rightHalf), "4+4");
  assert.equal(isLeftHalf(leftHalf), true);
  assert.equal(isLeftHalf(rightHalf), false);
  assert.deepEqual(parentOf(leftHalf), { start: 0, size: 8 });
  assert.deepEqual(parentOf(rightHalf), { start: 0, size: 8 });
  assert.deepEqual(partnerOf(rightHalf), leftHalf);
  assert.deepEqual(partnerOf(leftHalf), rightHalf);
  assert.equal(canMerge(leftHalf, rightHalf), true);
  assert.equal(canMerge(rightHalf, { start: 8, size: 4 }), false);
  assert.equal(canMerge(leftHalf, { start: 4, size: 2 }), false);
  assert.deepEqual(splitSpan(rightHalf), [
    { start: 4, size: 2 },
    { start: 6, size: 2 },
  ]);
  assert.throws(() => splitSpan(leafSpan(0)), RangeError);

  assert.equal(mergeDue({ start: 4, size: 4 }, 41), 17);
  assert.equal(isSummarySpan(leafSpan(3)), true);
  assert.equal(isSummarySpan({ start: 0, size: 4 }), true);
  assert.equal(isSummarySpan({ start: 0, size: 16 }), true);
  assert.equal(isSummarySpan({ start: 0, size: 2 }), false);
  assert.equal(isSummarySpan({ start: 0, size: 8 }), false);
  assert.equal(isVirtualSpan({ start: 0, size: 2 }), true);
  assert.equal(isVirtualSpan({ start: 4, size: 8 }), true);
  assert.equal(isVirtualSpan({ start: 0, size: 32 }), true);
  assert.equal(isVirtualSpan({ start: 0, size: 4 }), false);
  assert.equal(isVirtualSpan(leafSpan(0)), false);
  assert.deepEqual(fourWayParentOf(leafSpan(3)), { start: 0, size: 4 });
  assert.deepEqual(fourWayParentOf({ start: 20, size: 4 }), { start: 16, size: 16 });
  assert.deepEqual(fourWayParentOf({ start: 12, size: 4 }), { start: 0, size: 16 });
  assert.deepEqual(fourWayChildren({ start: 4, size: 16 }), [
    { start: 4, size: 4 },
    { start: 8, size: 4 },
    { start: 12, size: 4 },
    { start: 16, size: 4 },
  ]);
  assert.throws(() => fourWayChildren(leafSpan(0)), RangeError);

  assert.equal(covers([{ start: 0, size: 2 }, leafSpan(2)], 3), true);
  assert.equal(covers([{ start: 0, size: 2 }, leafSpan(3)], 4), false);
  assert.equal(covers([{ start: 0, size: 2 }], 3), false);
  assert.equal(covers([{ start: 0, size: 0 }], 0), false);
});

test("parseMemorySpans extracts spans from CompactionEntry and rejects non-memory or malformed blocks", () => {
  const validCompaction = makeEntry(
    20,
    CompactionEntry.kind,
    [
      userMsg(
        "The conversation history before this point was compacted into the following summary:\n\n<summary>\n<memory>\n0+4|user: discussed <memory> and </memory> tags inline\n4+2|assistant: confirmed\n6+1|user: next step\n</memory>\n\nOpening notes mentioning </memory> safely.\n</summary>",
      ),
    ],
    15,
  );
  assert.deepEqual(parseMemorySpans(validCompaction), [
    { start: 0, size: 4 },
    { start: 4, size: 2 },
    { start: 6, size: 1 },
  ]);

  const nonCompaction = makeEntry(21, "pi.user", [userMsg("<memory>\n0+1|fake\n</memory>")]);
  assert.equal(parseMemorySpans(nonCompaction), undefined);

  const nativeSummary = makeEntry(
    22,
    CompactionEntry.kind,
    [userMsg("<summary>\n## Goal\nPlain text summary.\n</summary>")],
    15,
  );
  assert.equal(parseMemorySpans(nativeSummary), undefined);

  const malformedLabel = makeEntry(
    23,
    CompactionEntry.kind,
    [userMsg("<summary>\n<memory>\n0+3|bad power of two\n</memory>\n</summary>")],
    15,
  );
  assert.equal(parseMemorySpans(malformedLabel), undefined);

  const missingBar = makeEntry(
    24,
    CompactionEntry.kind,
    [userMsg("<summary>\n<memory>\n0+1 without separator\n</memory>\n</summary>")],
    15,
  );
  assert.equal(parseMemorySpans(missingBar), undefined);

  assert.equal(parseMemorySpans(undefined), undefined);
});

test("fold keeps older merged lines intact and merges only the most due built sibling pairs", () => {
  const initial: Span[] = [
    { start: 0, size: 4 },
    { start: 4, size: 2 },
    { start: 6, size: 2 },
    leafSpan(8),
    leafSpan(9),
    leafSpan(10),
    leafSpan(11),
  ];

  const untouched = fold(
    initial,
    16,
    { min: 40, max: 100 },
    () => 10,
    () => true,
  );
  assert.deepEqual(untouched, initial);

  const foldedOnce = fold(
    initial,
    16,
    { min: 60, max: 65 },
    () => 10,
    () => true,
  );
  assert.deepEqual(foldedOnce.map(labelOf), ["0+4", "4+2", "6+2", "8+2", "10+1", "11+1"]);
  assert.deepEqual(foldedOnce.slice(0, 3), initial.slice(0, 3));

  const onlyBuilt10 = fold(
    initial,
    16,
    { min: 40, max: 65 },
    () => 10,
    (span) => labelOf(span) === "10+2",
  );
  assert.deepEqual(onlyBuilt10.map(labelOf), ["0+4", "4+2", "6+2", "8+1", "9+1", "10+2"]);
});

test("text helpers estimate CJK/ASCII tokens, normalize whitespace, and fit or clip cleanly", () => {
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
  assert.equal(estimateTokens("中文ab"), 3);
  assert.equal(oneLine("  hello\n\tworld  "), "hello world");

  const fitted = fitTokens("first clause; second clause; third clause is much longer", 8);
  assert.ok(fitted.endsWith("…"));
  assert.ok(estimateTokens(fitted) <= 8);

  const tiny = fitTokens("abcdefgh", 1);
  assert.equal(tiny, "…");

  const clipped = clipMiddle("0123456789abcdefghij", 10);
  assert.ok(clipped.startsWith("01234"));
  assert.ok(clipped.includes("10 characters omitted"));
  assert.ok(clipped.endsWith("fghij"));
});

test("search offsets address original characters after case folding and preserve separators", () => {
  for (const [text, query, expected] of [
    ["abc foo_bar", "FOO_bar", "foo_bar"],
    ["İ Hello", "hello", "Hello"],
  ] as const) {
    const [hit] = searchLeaves([{ index: 0, entry: 1, kind: "user", at: 1, text }], {
      query,
      limit: 1,
    });
    const match = hit?.matches[0];
    assert.ok(match);
    assert.equal(text.slice(match.offset, match.offset + match.length), expected);
  }
});

test("escaped tool paths can be located verbatim in the zoom text", () => {
  const projector = new LeafProjector();
  const path = String.raw`C:\logs\100%_ok.ts`;
  projector.extract(
    makeEntry(1, "pi.assistant", [
      assistantMsg([{ type: "toolCall", id: "a", name: "read", arguments: { path } }]),
    ]),
  );
  const [leaf] = projector.extract(
    makeEntry(2, "pi.tool-result", [
      { ...toolResultMsg("read", [{ type: "text", text: "done" }]), toolCallId: "a" },
    ]),
  );
  assert.ok(leaf);
  const [hit] = searchLeaves([{ ...leaf, index: 0 }], { query: path, tool: "read", limit: 1 });
  const match = hit?.matches[0];
  assert.ok(match);
  assert.equal(match.field, "path");
  assert.equal(leaf.text.slice(match.offset, match.offset + match.length), path);
});

test("grouped round emits one leaf for out-of-order parallel results across entries and retains raw fields", () => {
  const projector = new LeafProjector();
  const calls = makeEntry(1, "pi.assistant", [
    assistantMsg([
      { type: "toolCall", id: "a", name: "read", arguments: { path: "a.ts" } },
      { type: "toolCall", id: "b", name: "read", arguments: { path: "b.ts" } },
    ]),
  ]);
  assert.deepEqual(projector.extract(calls), []);
  assert.equal(projector.pendingEntry(), 1);
  assert.deepEqual(
    projector.extract(
      makeEntry(2, "pi.tool-result", [
        {
          ...toolResultMsg("read", [{ type: "text", text: "raw b" }]),
          toolCallId: "b",
        },
      ]),
    ),
    [],
  );
  assert.equal(projector.pendingEntry(), 1);
  const [leaf] = projector.extract(
    makeEntry(3, "pi.tool-result", [
      {
        ...toolResultMsg("read", [{ type: "text", text: "raw a" }]),
        toolCallId: "a",
      },
    ]),
  );
  assert.ok(leaf);
  assert.equal(leaf.entry, 1);
  assert.equal(leaf.kind, "assistant");
  assert.equal(leaf.prose, "");
  assert.equal(proseOf(leaf), "");
  assert.deepEqual(leaf.results, [2, 3]);
  assert.equal(sourceOf(leaf), "assistant: read a.ts; read b.ts");
  assert.match(leaf.text, /read \{"path":"a\.ts"\}: raw a/);
  assert.match(leaf.text, /read \{"path":"b\.ts"\}: raw b/);
  assert.deepEqual(leaf.fields, [
    { entry: 1, field: "arguments", text: '{"path":"a.ts"}', tool: "read" },
    { entry: 1, field: "path", text: "a.ts", tool: "read" },
    { entry: 3, field: "output", text: "raw a", tool: "read" },
    { entry: 1, field: "arguments", text: '{"path":"b.ts"}', tool: "read" },
    { entry: 1, field: "path", text: "b.ts", tool: "read" },
    { entry: 2, field: "output", text: "raw b", tool: "read" },
  ]);
  assert.equal(projector.pendingEntry(), undefined);
});

test("turnCalls pairs a turn's calls with the results its leaf kept, in call order", () => {
  const entries = [
    makeEntry(1, "pi.assistant", [
      assistantMsg([
        { type: "text", text: "Checking" },
        { type: "toolCall", id: "r", name: "read", arguments: { path: "a.ts" } },
        { type: "toolCall", id: "m", name: "memory", arguments: { action: "search" } },
        { type: "toolCall", id: "b", name: "bash", arguments: { command: "npm test" } },
        { type: "toolCall", id: "c", name: "codemode", arguments: { code: "x" } },
        { type: "toolCall", id: "w", name: "write", arguments: { path: "b.ts" } },
      ]),
    ]),
    makeEntry(2, "pi.tool-result", [
      {
        ...toolResultMsg("bash", [{ type: "text", text: "TS2322" }], true),
        toolCallId: "b",
        details: { exitCode: 2 },
      },
    ]),
    makeEntry(3, "pi.tool-result", [
      { ...toolResultMsg("memory", [{ type: "text", text: "lookup" }]), toolCallId: "m" },
    ]),
    makeEntry(4, "pi.tool-result", [
      {
        ...toolResultMsg("codemode", [{ type: "text", text: "only lookups" }]),
        toolCallId: "c",
        details: { calls: [{ name: "memory", status: "ok" }] },
      },
    ]),
    makeEntry(5, "pi.tool-result", [
      { ...toolResultMsg("read", [{ type: "text", text: "raw a" }]), toolCallId: "r" },
    ]),
  ];
  const projector = new LeafProjector();
  const leaf = entries.flatMap((entry) => projector.extract(entry))[0];
  assert.equal(leaf, undefined, "the write call is still open");
  const sealed = projector.extract(
    makeEntry(6, "pi.assistant", [assistantMsg([{ type: "text", text: "Next turn" }])]),
  )[0];
  assert.ok(sealed);
  assert.deepEqual(sealed.results, [2, 5]);
  assert.deepEqual(turnCalls(sealed, entries), [
    {
      tool: "read",
      args: { path: "a.ts" },
      result: { entry: 5, isError: false, output: "raw a" },
    },
    {
      tool: "bash",
      args: { command: "npm test" },
      result: { entry: 2, isError: true, output: "TS2322", details: { exitCode: 2 } },
    },
    { tool: "write", args: { path: "b.ts" } },
  ]);
  assert.deepEqual(turnCalls({ entry: 6, results: [] }, entries), []);
});

test("tool facts describe their calls while Memory keeps unknown and failed outcomes", () => {
  const projector = new LeafProjector((call, result) =>
    call.name === "ticket"
      ? `ticket ${String(call.arguments.action)}${result === undefined || result.isError ? "" : ` → ${result.content.length} part`}`
      : undefined,
  );
  projector.extract(
    makeEntry(1, "pi.assistant", [
      assistantMsg([
        { type: "toolCall", id: "a", name: "ticket", arguments: { action: "list", noise: "x" } },
        { type: "toolCall", id: "b", name: "ticket", arguments: { action: "send" } },
        { type: "toolCall", id: "c", name: "grep", arguments: { pattern: "TODO" } },
        { type: "toolCall", id: "d", name: "ticket", arguments: { action: "read" } },
      ]),
    ]),
  );
  projector.extract(
    makeEntry(2, "pi.tool-result", [
      { ...toolResultMsg("ticket", [{ type: "text", text: "- tk-1" }]), toolCallId: "a" },
    ]),
  );
  projector.extract(
    makeEntry(3, "pi.tool-result", [
      {
        ...toolResultMsg("ticket", [{ type: "text", text: "unknown ticket" }], true),
        toolCallId: "b",
      },
    ]),
  );
  projector.extract(
    makeEntry(4, "pi.tool-result", [
      { ...toolResultMsg("grep", [{ type: "text", text: "a.ts:1" }]), toolCallId: "c" },
    ]),
  );
  const [leaf] = projector.extract(
    makeEntry(5, "pi.assistant", [assistantMsg([{ type: "text", text: "next" }])]),
  );
  assert.ok(leaf);
  assert.equal(
    sourceOf(leaf),
    'assistant: ticket list → 1 part; ticket send (error): unknown ticket; grep {"pattern":"TODO"}: a.ts:1; ticket read (result unknown)',
  );
  assert.match(
    leaf.text,
    /ticket \{"action":"list","noise":"x"\}: - tk-1/,
    "raw text keeps evidence",
  );
});

test("pending round queues intervening user and notice leaves in original order", () => {
  const projector = new LeafProjector();
  projector.extract(
    makeEntry(1, "pi.assistant", [
      assistantMsg([{ type: "toolCall", id: "x", name: "read", arguments: { path: "a.ts" } }]),
    ]),
  );
  assert.deepEqual(projector.extract(makeEntry(2, "pi.user", [userMsg("inserted question")])), []);
  const notice = {
    ...makeEntry(3, "eevee.notice", [
      userMsg(
        "The user answered your question:\n1. 数据库选型？\n   Answer: SQLite，暂时不要引入外部服务",
      ),
    ]),
    data: {
      type: "inbox_answered",
      inboxId: "inb-1",
      kind: "question",
      questions: ["数据库选型？"],
      answers: ["SQLite，暂时不要引入外部服务"],
    },
  } as EntryRecord;
  assert.deepEqual(projector.extract(notice), []);
  assert.equal(projector.pendingEntry(), 1);
  const leaves = projector.extract(
    makeEntry(4, "pi.tool-result", [
      {
        ...toolResultMsg("read", [{ type: "text", text: "raw a" }]),
        toolCallId: "x",
      },
    ]),
  );
  assert.deepEqual(
    leaves.map((leaf) => leaf.entry),
    [1, 2, 3],
  );
  assert.equal(leaves[1]?.text, "inserted question");
  assert.equal(leaves[2]?.kind, "user");
  assert.equal(leaves[2]?.text, "数据库选型？\nAnswer: SQLite，暂时不要引入外部服务");
});

test("next valid assistant seals pending round with unknown results; orphan, mismatched, and reused call ids do not cross rounds", () => {
  const projector = new LeafProjector();
  projector.extract(
    makeEntry(1, "pi.assistant", [
      assistantMsg([
        { type: "text", text: "working" },
        { type: "toolCall", id: "x", name: "read", arguments: { path: "a.ts" } },
        { type: "toolCall", id: "y", name: "bash", arguments: { command: "npm run check" } },
      ]),
    ]),
  );
  assert.deepEqual(
    projector.extract(
      makeEntry(2, "pi.tool-result", [
        {
          ...toolResultMsg("bash", [{ type: "text", text: "orphan output" }]),
          toolCallId: "nope",
        },
      ]),
    ),
    [],
  );
  assert.deepEqual(
    projector.extract(
      makeEntry(3, "pi.tool-result", [
        {
          ...toolResultMsg("bash", [{ type: "text", text: "mismatched output" }]),
          toolCallId: "x",
        },
      ]),
    ),
    [],
  );
  assert.deepEqual(
    projector.extract(
      makeEntry(4, "pi.tool-result", [
        {
          ...toolResultMsg("read", [{ type: "text", text: "raw a" }]),
          toolCallId: "x",
        },
      ]),
    ),
    [],
  );
  const sealed = projector.extract(
    makeEntry(5, "pi.assistant", [assistantMsg([{ type: "text", text: "done" }])]),
  );
  assert.equal(sealed.length, 2);
  const [grouped, plain] = sealed;
  assert.ok(grouped && plain);
  assert.equal(grouped.entry, 1);
  assert.deepEqual(grouped.results, [4]);
  assert.ok(grouped.source?.includes("npm run check"));
  assert.ok(grouped.source?.includes("(result unknown)"));
  assert.match(grouped.text, /bash \{"command":"npm run check"\}: \(result unknown\)/);
  assert.equal(grouped.text.includes("orphan output"), false);
  assert.equal(grouped.text.includes("mismatched output"), false);
  assert.ok(grouped.fields?.some((field) => field.field === "arguments" && field.tool === "bash"));
  assert.equal(
    grouped.fields?.some((field) => field.field === "output" && field.tool === "bash"),
    false,
  );
  assert.equal(plain.entry, 5);
  assert.equal(plain.text, "done");
  assert.equal(projector.pendingEntry(), undefined);

  projector.extract(
    makeEntry(6, "pi.assistant", [
      assistantMsg([{ type: "toolCall", id: "x", name: "read", arguments: { path: "b.ts" } }]),
    ]),
  );
  const [second] = projector.extract(
    makeEntry(7, "pi.tool-result", [
      {
        ...toolResultMsg("read", [{ type: "text", text: "raw b" }]),
        toolCallId: "x",
      },
    ]),
  );
  assert.ok(second);
  assert.equal(second.entry, 6);
  assert.deepEqual(second.results, [7]);
  assert.equal(sourceOf(second), "assistant: read b.ts");
  assert.equal(second.text.includes("raw a"), false);
  assert.deepEqual(
    projector.extract(
      makeEntry(8, "pi.tool-result", [
        {
          ...toolResultMsg("read", [{ type: "text", text: "raw a late" }]),
          toolCallId: "x",
        },
      ]),
    ),
    [],
  );
});

test("lookup calls and pure-lookup codemode results are excluded without recording evidence", () => {
  const projector = new LeafProjector();
  assert.deepEqual(
    projector.extract(
      makeEntry(1, "pi.assistant", [
        assistantMsg([
          { type: "text", text: "Checking" },
          { type: "toolCall", id: "z", name: "zoom", arguments: { id: 0 } },
          { type: "toolCall", id: "r", name: "read", arguments: { path: "a.ts" } },
        ]),
      ]),
    ),
    [],
  );
  assert.deepEqual(
    projector.extract(
      makeEntry(2, "pi.tool-result", [
        {
          ...toolResultMsg("zoom", [{ type: "text", text: "zoom-output-secret" }]),
          toolCallId: "z",
        },
      ]),
    ),
    [],
  );
  assert.equal(projector.pendingEntry(), 1);
  const [leaf] = projector.extract(
    makeEntry(3, "pi.tool-result", [
      {
        ...toolResultMsg("read", [{ type: "text", text: "raw a" }]),
        toolCallId: "r",
      },
    ]),
  );
  assert.ok(leaf);
  assert.deepEqual(leaf.results, [3]);
  assert.equal(leaf.text.includes("zoom-output-secret"), false);
  assert.equal(
    leaf.fields?.some((field) => field.tool === "zoom"),
    false,
  );

  projector.extract(
    makeEntry(4, "pi.assistant", [
      assistantMsg([{ type: "toolCall", id: "c", name: "codemode", arguments: { code: "x" } }]),
    ]),
  );
  assert.deepEqual(
    projector.extract(
      makeEntry(5, "pi.tool-result", [
        {
          ...toolResultMsg("codemode", [{ type: "text", text: "lookup secret" }]),
          toolCallId: "c",
          details: { calls: [{ name: "memory", status: "ok" }] },
        },
      ]),
    ),
    [],
  );
  assert.equal(projector.pendingEntry(), undefined);

  const [plain] = projector.extract(
    makeEntry(6, "pi.assistant", [
      assistantMsg([
        { type: "text", text: "plain after lookup" },
        { type: "toolCall", id: "s", name: "search", arguments: { query: "foo" } },
      ]),
    ]),
  );
  assert.ok(plain);
  assert.equal(plain.text, "plain after lookup");
  assert.equal(plain.results, undefined);
  assert.deepEqual(
    projector.extract(
      makeEntry(7, "pi.tool-result", [
        {
          ...toolResultMsg("search", [{ type: "text", text: "search secret" }]),
          toolCallId: "s",
        },
      ]),
    ),
    [],
  );
});

test("codemode records only final findings and call counts, excluding pure memory lookups", () => {
  const round = (calls: readonly { name: string; status: string }[]) => {
    const projector = new LeafProjector();
    projector.extract(
      makeEntry(2, "pi.assistant", [
        assistantMsg([
          { type: "toolCall", id: "tc-1", name: "codemode", arguments: { code: "run()" } },
        ]),
      ]),
    );
    return projector.extract(
      makeEntry(3, "pi.tool-result", [
        {
          ...toolResultMsg("codemode", [{ type: "text", text: "finding" }]),
          details: { calls },
        },
      ]),
    )[0];
  };
  assert.equal(round([{ name: "memory", status: "ok" }]), undefined);
  const leaf = round([
    { name: "read", status: "success" },
    { name: "read", status: "success" },
    { name: "grep", status: "error" },
  ]);
  assert.ok(leaf);
  assert.equal(leaf.entry, 2);
  assert.equal(leaf.kind, "assistant");
  assert.deepEqual(leaf.results, [3]);
  assert.equal(leaf.source, "codemode [read×2, grep×1, 1 failed]: finding");
  assert.deepEqual(leaf.fields, [
    { entry: 2, field: "arguments", text: '{"code":"run()"}', tool: "codemode" },
    { entry: 3, field: "output", text: "finding", tool: "codemode" },
  ]);
  assert.equal(
    round([{ name: "read", status: "cancelled" }])?.source,
    "codemode [read×1, 1 failed]: finding",
  );
});

test("async notices attribute inbox, ticket, and task entries from structured data", () => {
  const answered = leafOf({
    ...makeEntry(1, "eevee.notice", [
      userMsg(
        "The user answered your question:\n1. 数据库选型？\n   Answer: SQLite，暂时不要引入外部服务",
      ),
    ]),
    data: {
      type: "inbox_answered",
      inboxId: "inb-1",
      kind: "question",
      questions: ["数据库选型？"],
      answers: ["SQLite，暂时不要引入外部服务"],
    },
  } as EntryRecord);
  assert.ok(answered);
  assert.equal(answered.kind, "user");
  assert.equal(answered.text, "数据库选型？\nAnswer: SQLite，暂时不要引入外部服务");
  assert.equal(proseOf(answered), answered.text);
  assert.equal(answered.text.includes("The user answered"), false);
  assert.deepEqual(answered.fields, [
    { entry: 1, field: "prose", text: "数据库选型？\nAnswer: SQLite，暂时不要引入外部服务" },
  ]);

  const review = leafOf({
    ...makeEntry(2, "eevee.notice", [
      userMsg("The user replied to your review request:\nSummary: 存储接口草案\nResponse: 批准"),
    ]),
    data: {
      type: "inbox_answered",
      inboxId: "inb-2",
      kind: "review",
      subject: "存储接口草案",
      response: "批准，但不要引入外部服务",
    },
  } as EntryRecord);
  assert.equal(review?.kind, "user");
  assert.equal(review?.text, "存储接口草案\nResponse: 批准，但不要引入外部服务");

  const dismissed = leafOf({
    ...makeEntry(3, "eevee.notice", [userMsg("The user dismissed your question.")]),
    data: { type: "inbox_dismissed", inboxId: "inb-3", kind: "question" },
  } as EntryRecord);
  assert.equal(dismissed?.kind, "user");
  assert.equal(dismissed?.text, "Dismissed question inb-3");
  assert.equal(dismissed?.text.includes("SQLite"), false);

  const ticketText = "Ticket T-1 [review] 存储接口:\n\nWorker report body";
  const ticket = leafOf({
    ...makeEntry(4, "eevee.notice", [userMsg(ticketText)]),
    data: {
      type: "ticket_report",
      ticketId: "T-1",
      status: "review",
      conversationId: 99,
      title: "存储接口",
    },
  } as EntryRecord);
  assert.ok(ticket);
  assert.equal(ticket.kind, "tool");
  assert.equal(ticket.text, ticketText);
  assert.equal(proseOf(ticket), ticketText);
  assert.equal(sourceOf(ticket), "tool: Ticket T-1 [review] 存储接口");
  assert.deepEqual(ticket.fields, [{ entry: 4, field: "prose", text: ticketText }]);

  const reportsText =
    "Ticket T-1 [review] 存储接口:\n\nfirst body\n\n---\n\nTicket T-2 [failed]:\n\nsecond body";
  const reports = leafOf({
    ...makeEntry(5, "eevee.notice", [userMsg(reportsText)]),
    data: {
      type: "ticket_reports",
      reports: [
        {
          type: "ticket_report",
          ticketId: "T-1",
          status: "review",
          conversationId: 99,
          title: "存储接口",
        },
        { type: "ticket_report", ticketId: "T-2", status: "failed", conversationId: 100 },
      ],
    },
  } as EntryRecord);
  assert.equal(reports?.kind, "tool");
  assert.equal(
    reports && sourceOf(reports),
    "tool: Ticket T-1 [review] 存储接口; Ticket T-2 [failed]",
  );

  const taskText =
    "Background task task-3 failed with code 1.\nCommand: npm test\n\nOutput (tail):\nsrc/a.ts:42 TS2322 actual";
  const task = leafOf({
    ...makeEntry(6, "eevee.task-notification", [userMsg(taskText)]),
    data: {
      taskId: "task-3",
      status: "failed",
      command: "npm test",
      exitCode: 1,
      error: "exit 1",
    },
  } as EntryRecord);
  assert.ok(task);
  assert.equal(task.kind, "tool");
  assert.equal(proseOf(task), "");
  assert.equal(sourceOf(task), "tool: task task-3 [failed] [exit 1]: npm test (exit 1)");
  assert.deepEqual(task.fields, [
    { entry: 6, field: "arguments", text: "npm test" },
    { entry: 6, field: "output", text: taskText },
    { entry: 6, field: "diagnostics", text: "exit 1" },
  ]);

  assert.equal(
    leafOf({
      ...makeEntry(7, "eevee.notice", [userMsg("mystery")]),
      data: { type: "something_else" },
    } as EntryRecord),
    undefined,
  );
});

test("grouped source preserves execution status and structured diagnostics while text and fields retain raw evidence", () => {
  const round = (options: {
    call: {
      id: string;
      name: string;
      arguments: { path?: string; content?: string; command?: string; background?: boolean };
    };
    output: string;
    isError?: boolean;
    details?: ToolResultMessage["details"];
    data?: unknown;
  }) => {
    const projector = new LeafProjector();
    projector.extract(
      makeEntry(1, "pi.assistant", [
        assistantMsg([
          {
            type: "toolCall",
            id: options.call.id,
            name: options.call.name,
            arguments: options.call.arguments,
          },
        ]),
      ]),
    );
    const entry = {
      ...makeEntry(2, "pi.tool-result", [
        {
          ...toolResultMsg(
            options.call.name,
            [{ type: "text", text: options.output }],
            options.isError,
          ),
          toolCallId: options.call.id,
          ...(options.details === undefined ? {} : { details: options.details }),
        },
      ]),
      ...(options.data === undefined ? {} : { data: options.data }),
    } as EntryRecord;
    return projector.extract(entry)[0];
  };

  const written = round({
    call: {
      id: "w",
      name: "write",
      arguments: { path: "src/a.ts", content: "line1\nSECRET_BODY" },
    },
    output: "wrote file",
  });
  assert.ok(written);
  assert.equal(written.source, "write src/a.ts (2 lines)");
  assert.equal(written.source?.includes("SECRET_BODY"), false);
  assert.ok(written.text.includes("SECRET_BODY"));
  assert.deepEqual(
    written.fields?.find((field) => field.field === "path"),
    {
      entry: 1,
      field: "path",
      text: "src/a.ts",
      tool: "write",
    },
  );
  assert.ok(
    written.fields?.some(
      (field) => field.field === "arguments" && field.text.includes("SECRET_BODY"),
    ),
  );

  const failed = round({
    call: { id: "b", name: "bash", arguments: { command: `run ${"x".repeat(2000)}` } },
    output: "src/a.ts:42 error TS2322 actual output",
    isError: true,
    details: { exitCode: 1 },
    data: {
      diagnostics: [{ severity: "error", code: "TS2322", message: "src/a.ts:42 TS2322 mismatch" }],
    },
  });
  assert.ok(failed);
  assert.ok(failed.source?.includes("[exit 1]"));
  assert.ok(failed.source?.includes("(error)"));
  assert.ok(failed.source?.includes("TS2322"));
  assert.deepEqual(
    failed.fields?.find((field) => field.field === "diagnostics"),
    {
      entry: 2,
      field: "diagnostics",
      text: "error TS2322: src/a.ts:42 TS2322 mismatch",
      tool: "bash",
    },
  );
  assert.deepEqual(
    failed.fields?.find((field) => field.field === "output"),
    {
      entry: 2,
      field: "output",
      text: "src/a.ts:42 error TS2322 actual output",
      tool: "bash",
    },
  );
  assert.ok(failed.text.includes("TS2322 mismatch"));

  const backgrounded = round({
    call: { id: "bg", name: "bash", arguments: { command: "npm run dev", background: true } },
    output: "Started background task task-7.",
    details: { backgrounded: true, taskId: "task-7" },
  });
  assert.ok(backgrounded?.source?.includes("[background task-7]"));

  const timedOut = round({
    call: { id: "t", name: "bash", arguments: { command: "npm test" } },
    output: "timed out",
    isError: true,
    details: { timedOut: true },
  });
  assert.ok(timedOut?.source?.includes("[timed out]"));
  assert.ok(timedOut?.source?.includes("(error)"));
});

test("repeated reads merge in grouped source but keep separate field evidence", () => {
  const projector = new LeafProjector();
  projector.extract(
    makeEntry(1, "pi.assistant", [
      assistantMsg([
        { type: "toolCall", id: "r1", name: "read", arguments: { path: "a.ts" } },
        { type: "toolCall", id: "r2", name: "read", arguments: { path: "a.ts" } },
      ]),
    ]),
  );
  projector.extract(
    makeEntry(2, "pi.tool-result", [
      { ...toolResultMsg("read", [{ type: "text", text: "same raw" }]), toolCallId: "r1" },
    ]),
  );
  const [leaf] = projector.extract(
    makeEntry(3, "pi.tool-result", [
      { ...toolResultMsg("read", [{ type: "text", text: "same raw" }]), toolCallId: "r2" },
    ]),
  );
  assert.ok(leaf);
  assert.equal(sourceOf(leaf), "assistant: read a.ts");
  assert.deepEqual(leaf.results, [2, 3]);
  assert.equal(leaf.fields?.filter((field) => field.field === "output").length, 2);
  assert.equal(leaf.text.split("same raw").length - 1, 2);
});

test("failed bash keeps a diagnostic among distinct passing checks", () => {
  const lines = Array.from({ length: 600 }, (_, i) => `ok ${i} unrelated check ${i}`);
  const diagnostic = "src/queue.ts:84:12 error TS2319: ledger";
  lines[300] = diagnostic;
  const output = lines.join("\n");
  const bashProjector = new LeafProjector();
  bashProjector.extract(
    makeEntry(1, "pi.assistant", [
      assistantMsg([
        { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "npm run check" } },
      ]),
    ]),
  );
  const [leaf] = bashProjector.extract(
    makeEntry(2, "pi.tool-result", [toolResultMsg("bash", [{ type: "text", text: output }], true)]),
  );
  assert.ok(leaf?.source);
  assert.ok(leaf.text.endsWith(output));
  assert.ok(leaf.source.includes(diagnostic));
  assert.ok(leaf.source.includes(lines[0] ?? ""));
  assert.ok(leaf.source.endsWith("check 599"));
  assert.ok(estimateTokens(leaf.source) <= 1024);
});

test("failed bash projections retain a buried diagnostic without changing raw output", () => {
  const noise = "log line\n".repeat(1100);
  const diagnostic = "Atlas diagnostic failure ERR_PEARL_672 src/atlas.ts:184";
  const output = `Atlas test\n${noise}${diagnostic}\n${noise}failed`;
  const projector = new LeafProjector();
  projector.extract(
    makeEntry(1, "pi.assistant", [
      assistantMsg([
        { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "npm test Atlas" } },
      ]),
    ]),
  );
  const [leaf] = projector.extract(
    makeEntry(2, "pi.tool-result", [toolResultMsg("bash", [{ type: "text", text: output }], true)]),
  );
  assert.ok(leaf?.source);
  assert.ok(leaf.text.endsWith(output));
  assert.ok(leaf.source.includes(diagnostic));
  assert.ok(leaf.source.startsWith("bash npm test Atlas"));
  assert.ok(leaf.source.endsWith("failed"));
  assert.ok(estimateTokens(leaf.source) <= 1024);
});

test("leafOf skips head markers, system, failed assistants, thinking, and memory lookup tools", () => {
  const compactionHead = makeEntry(1, CompactionEntry.kind, [userMsg("<memory>...</memory>")], 1);
  assert.equal(leafOf(compactionHead), undefined);

  const sysOnly = makeEntry(2, "pi.system", [systemMsg("base")]);
  assert.equal(leafOf(sysOnly), undefined);

  const errorAssistant = makeEntry(3, "pi.assistant", [
    assistantMsg([{ type: "text", text: "partial crash" }], "error"),
  ]);
  assert.equal(leafOf(errorAssistant), undefined);

  const thinkingAndLookupOnly = makeEntry(4, "pi.assistant", [
    assistantMsg([
      { type: "thinking", thinking: "secret chain of thought" },
      { type: "toolCall", id: "c1", name: "zoom", arguments: { id: 0, n: 2 } },
      { type: "toolCall", id: "c2", name: "search", arguments: { query: "foo" } },
      { type: "toolCall", id: "c5", name: "memory", arguments: { action: "search", query: "foo" } },
    ]),
  ]);
  assert.equal(leafOf(thinkingAndLookupOnly), undefined);

  const zoomResult = makeEntry(5, "pi.tool-result", [
    toolResultMsg("zoom", [{ type: "text", text: "0+1|..." }]),
  ]);
  assert.equal(leafOf(zoomResult), undefined);

  const searchResult = makeEntry(6, "pi.tool-result", [
    toolResultMsg("search", [{ type: "text", text: "hits..." }]),
  ]);
  assert.equal(leafOf(searchResult), undefined);
  assert.equal(
    leafOf(
      makeEntry(10, "pi.tool-result", [
        toolResultMsg("memory", [{ type: "text", text: "hits..." }]),
      ]),
    ),
    undefined,
  );

  const richAssistant = makeEntry(7, "pi.assistant", [
    assistantMsg([
      { type: "thinking", thinking: "must be omitted" },
      { type: "text", text: "Checking file" },
      { type: "toolCall", id: "c3", name: "zoom", arguments: { id: 0, n: 1 } },
      { type: "toolCall", id: "c4", name: "read", arguments: { path: "src/app.ts" } },
    ]),
  ]);
  const richProjector = new LeafProjector();
  assert.deepEqual(richProjector.extract(richAssistant), []);
  assert.equal(richProjector.pendingEntry(), 7);
  const [assistantLeaf] = richProjector.extract(
    makeEntry(12, "pi.tool-result", [
      {
        ...toolResultMsg("read", [{ type: "text", text: "file body" }]),
        toolCallId: "c4",
      },
    ]),
  );
  assert.ok(assistantLeaf);
  assert.equal(assistantLeaf.kind, "assistant");
  assert.equal(assistantLeaf.entry, 7);
  assert.equal(assistantLeaf.prose, "Checking file");
  assert.equal(proseOf(assistantLeaf), "Checking file");
  assert.equal(sourceOf(assistantLeaf), "assistant: Checking file; read src/app.ts");
  assert.deepEqual(assistantLeaf.results, [12]);
  assert.equal(assistantLeaf.text.includes("must be omitted"), false);
  assert.equal(assistantLeaf.source?.includes("must be omitted"), false);

  const nestedProjector = new LeafProjector();
  const nestedEntry = makeEntry(11, "pi.assistant", [
    assistantMsg([
      {
        type: "toolCall",
        id: "c5",
        name: "ask_user",
        arguments: {
          kind: "question",
          questions: [
            {
              question: "Which\nlayout?",
              recommended: "Sections",
              multiSelect: true,
              options: [{ label: "Sections", description: "One per topic" }, "Table"],
            },
          ],
        },
      },
      { type: "toolCall", id: "c6", name: "bash", arguments: { command: "x".repeat(400) } },
    ]),
  ]);
  assert.equal(leafOf(nestedEntry), undefined);
  assert.deepEqual(nestedProjector.extract(nestedEntry), []);
  nestedProjector.extract(
    makeEntry(13, "pi.tool-result", [
      {
        ...toolResultMsg("ask_user", [{ type: "text", text: "Added your question to the Inbox." }]),
        toolCallId: "c5",
      },
    ]),
  );
  const [nestedLeaf] = nestedProjector.extract(
    makeEntry(14, "pi.tool-result", [
      {
        ...toolResultMsg("bash", [{ type: "text", text: "done" }]),
        toolCallId: "c6",
      },
    ]),
  );
  assert.ok(nestedLeaf);
  assert.deepEqual(nestedLeaf.results, [13, 14]);
  assert.ok(nestedLeaf.source?.includes("Added your question to the Inbox."));
  assert.ok(nestedLeaf.text.includes("Which"));
  assert.ok(nestedLeaf.text.includes("x".repeat(400)));

  const toolErr = makeEntry(8, "pi.tool-result", [
    toolResultMsg("read", [{ type: "text", text: "ENOENT" }], true),
  ]);
  assert.equal(leafOf(toolErr), undefined);
  const toolProjector = new LeafProjector();
  toolProjector.extract(
    makeEntry(20, "pi.assistant", [
      assistantMsg([
        {
          type: "toolCall",
          id: "tc-1",
          name: "read",
          arguments: { path: "src/missing.ts" },
        },
      ]),
    ]),
  );
  const [toolLeaf] = toolProjector.extract(toolErr);
  assert.ok(toolLeaf);
  assert.equal(toolLeaf.kind, "assistant");
  assert.equal(toolLeaf.text, 'read {"path":"src/missing.ts"} (error): ENOENT');
  assert.equal(sourceOf(toolLeaf), "assistant: read src/missing.ts (error): ENOENT");
  assert.equal(proseOf(toolLeaf), "");

  const userWithImage = makeEntry(9, "pi.user", [
    userMsg([
      { type: "text", text: "See screenshot" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]),
  ]);
  const userLeaf = leafOf(userWithImage);
  assert.equal(userLeaf?.kind, "user");
  assert.equal(userLeaf?.text, "See screenshot\n[image]");
  assert.equal(userLeaf?.prose, "See screenshot\n[image]");
  assert.deepEqual(userLeaf?.fields, [
    { entry: 9, field: "prose", text: "See screenshot\n[image]" },
  ]);
});

test("spanText, leafPreview, composeView, and recallBudget preserve prefixes and fall back cleanly", () => {
  const leaves: Leaf[] = Array.from({ length: 8 }, (_, index) => ({
    index,
    entry: (index + 1) * 10,
    kind: index % 2 === 0 ? "user" : "assistant",
    text: `message-${index} content`,
    at: 1_700_000_000_000 + index * 1000,
  }));
  const nodes = new Map<string, string>([
    ["0+1", "m0"],
    ["1+1", "m1"],
    ["2+1", "m2"],
    ["3+1", "m3"],
    ["4+1", "m4"],
    ["5+1", "m5"],
    ["2+2", "m2-3"],
    ["0+4", "m0-3"],
  ]);
  const store = fakeViewStore({ leaves, nodes });

  assert.equal(spanText(store, { start: 0, size: 2 }), "m0 m1");
  assert.equal(spanText(store, { start: 4, size: 2 }), "m4 m5");
  assert.equal(spanText(store, { start: 6, size: 2 }), undefined);
  assert.equal(leafPreview(leaves[6] as Leaf), "user: message-6 content");
  assert.equal(spanText(store, leafSpan(6)), `${PENDING_LINE} user: message-6 content`);
  assert.equal(lineOf(store, { start: 0, size: 2 }), "0+2|m0 m1");

  const previousSpans: Span[] = [{ start: 0, size: 2 }, leafSpan(2), leafSpan(3)];
  const keptPrefixView = composeView(store, 70, previousSpans, { min: 100, max: 200 });
  assert.deepEqual(keptPrefixView.spans.map(labelOf), ["0+2", "2+1", "3+1", "4+1", "5+1"]);

  const rebuiltView = composeView(store, 50, undefined, { min: 1, max: 1 });
  assert.deepEqual(rebuiltView.spans.map(labelOf), ["0+4"]);
  assert.equal(covers(rebuiltView.spans, 4), true);

  const invalidPrev = composeView(store, 50, [{ start: 0, size: 2 }, leafSpan(3)], {
    min: 100,
    max: 200,
  });
  assert.deepEqual(invalidPrev.spans.map(labelOf), ["0+1", "1+1", "2+1", "3+1"]);

  const bigBudget = recallBudget(1_000_000, 400_000);
  assert.deepEqual(bigBudget.compaction, { reserveTokens: 600_000, keepRecentTokens: 0 });
  assert.deepEqual(bigBudget.view, { min: 20_000, max: 40_000 });

  const customBudget = recallBudget(200_000, 80_000, 0.2);
  assert.deepEqual(customBudget.compaction, { reserveTokens: 120_000, keepRecentTokens: 0 });
  assert.deepEqual(customBudget.view, { min: 8_000, max: 16_000 });

  assert.deepEqual(compactionBudget(1_000_000, 400_000, 0.1), {
    reserveTokens: 600_000,
    keepRecentTokens: 40_000,
  });
  assert.equal(effectiveContextTokens(1_000_000, 400_000), 400_000);
  assert.equal(effectiveContextTokens(200_000, 400_000), 200_000 - 16_384);
  assert.deepEqual(maximalSpans(0), []);
  assert.deepEqual(maximalSpans(13).map(labelOf), ["0+8", "8+4", "12+1"]);

  const tinyWindowBudget = recallBudget(10_000, 80_000);
  assert.deepEqual(tinyWindowBudget.compaction, {
    reserveTokens: 2_500,
    keepRecentTokens: 0,
  });
  assert.deepEqual(compactionBudget(16_000, 1_000, 0.1), {
    reserveTokens: 15_000,
    keepRecentTokens: 100,
  });
  assert.equal(recallBudget(undefined, 80_000).compaction, null);
});

test("the diagnostics block Pi appends to a tool's output is kept once, as diagnostics, not inside the output or the line", () => {
  const roundWith = (content: string[], data?: unknown) => {
    const projector = new LeafProjector();
    projector.extract(
      makeEntry(1, "pi.assistant", [
        assistantMsg([
          { type: "toolCall", id: "r", name: "read", arguments: { path: "missing.md" } },
        ]),
      ]),
    );
    const entry = {
      ...makeEntry(2, "pi.tool-result", [
        {
          ...toolResultMsg(
            "read",
            content.map((text) => ({ type: "text" as const, text })),
            true,
          ),
          toolCallId: "r",
        },
      ]),
      ...(data === undefined ? {} : { data }),
    } as EntryRecord;
    return projector.extract(entry)[0];
  };
  const fieldText = (leaf: Pick<Leaf, "fields"> | undefined, kind: LeafFieldKind) =>
    leaf?.fields?.find((field) => field.field === kind)?.text;

  const failed = roundWith(
    ["partial listing", "<harness>\n[error] ENOENT: no such file or directory\n</harness>"],
    { diagnostics: [{ severity: "error", code: "ENOENT", message: "no such file or directory" }] },
  );
  assert.ok(failed);
  assert.equal(fieldText(failed, "output"), "partial listing");
  assert.equal(fieldText(failed, "diagnostics"), "error ENOENT: no such file or directory");
  assert.equal(failed.text.includes("<harness>"), false);
  assert.equal(
    failed.source,
    "read missing.md (error): partial listing\nerror ENOENT: no such file or directory",
  );

  const onlyDiagnostics = roundWith(["<harness>\n[error] ENOENT: no such file\n</harness>"], {
    diagnostics: [{ severity: "error", message: "ENOENT: no such file" }],
  });
  assert.equal(fieldText(onlyDiagnostics, "output"), undefined);
  assert.equal(onlyDiagnostics?.source, "read missing.md (error): error: ENOENT: no such file");

  const quoted = "<harness>\n[error] text the tool itself printed\n</harness>";
  const toolText = roundWith(["before", quoted]);
  assert.equal(
    fieldText(toolText, "output"),
    `before\n${quoted}`,
    "without Pi diagnostics the text is the tool's own",
  );
});
