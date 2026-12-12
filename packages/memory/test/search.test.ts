import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import {
  createMemoryExtension,
  type LeafDraft,
  type LeafKind,
  MEMORY_GUIDE,
  type MemoryBinding,
  MemoryStore,
  parseTimeBound,
  queryTerms,
} from "../src/index.ts";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 1);

const fakeHarness = {
  snapshot: async () => undefined,
  commit: async () => {
    throw new Error("unused");
  },
} as unknown as Pick<Harness, "snapshot" | "commit">;

async function storeOf(
  messages: readonly (string | { text: string; kind?: LeafKind; at?: number })[],
): Promise<MemoryStore> {
  const store = await MemoryStore.open(fakeHarness, 1 as ConversationId, BACKGROUND_CONTEXT);
  const drafts: LeafDraft[] = messages.map((message, index) => {
    const spec = typeof message === "string" ? { text: message } : message;
    return {
      entry: index + 1,
      kind: spec.kind ?? "user",
      text: spec.text,
      at: spec.at ?? T0 + index * 1000,
    };
  });
  store.append(drafts, drafts.length);
  return store;
}

const ids = (hits: readonly { index: number }[]) => hits.map((hit) => hit.index);

test("queryTerms keeps paths, symbols and CJK fragments while splitting on punctuation", () => {
  assert.deepEqual(queryTerms("packages/memory/src/store.ts foo-bar err_code."), [
    "packages/memory/src/store.ts",
    "foo-bar",
    "err_code",
  ]);
  assert.deepEqual(queryTerms("登录，故障 登录"), ["登录", "故障"]);
  assert.deepEqual(queryTerms("  -- ... "), []);
});

test("search matches CJK substrings and multi-fragment Chinese queries", async () => {
  const store = await storeOf(["修复登录故障", "部署完成", "登录页面的样式故障已修复"]);
  assert.deepEqual(ids(store.search({ query: "登录", limit: 10 })).sort(), [0, 2]);
  assert.deepEqual(ids(store.search({ query: "登录，故障", limit: 10 })).sort(), [0, 2]);
  assert.deepEqual(ids(store.search({ query: "修复登录", limit: 10 })), [0]);
});

test("search distinguishes literal identifiers while ignoring case", async () => {
  const store = await storeOf([
    "Refreshed the OAuthToken cache",
    "set routerMemoryViewRatio to 0.2",
    "the memory_view ratio is clamped",
    "nothing relevant here",
  ]);
  assert.deepEqual(ids(store.search({ query: "oauth", limit: 10 })), [0]);
  assert.deepEqual(ids(store.search({ query: "oauth_token", limit: 10 })), []);
  assert.deepEqual(ids(store.search({ query: "memory", limit: 10 })).sort(), [1, 2]);
  assert.deepEqual(ids(store.search({ query: "memoryView", limit: 10 })).sort(), [1]);
  assert.deepEqual(ids(store.search({ query: "packages/memory/src/store.ts", limit: 10 })), []);
});

test("ranking prefers coverage, then exact phrase or terms, then shorter fields, then recency", async () => {
  const store = await storeOf([
    "deploy failed with timeout",
    "the deploy pipeline is fine",
    "timeout deploy deploy deploy",
    "failed deploy, then a timeout",
    "deploy",
  ]);
  const any = ids(store.search({ query: "deploy timeout", limit: 10, match: "any" }));
  assert.deepEqual(any.slice(0, 3).sort(), [0, 2, 3]);
  assert.deepEqual(any.slice(3).sort(), [1, 4]);

  const phrase = ids(store.search({ query: "deploy failed", limit: 10 }));
  assert.deepEqual(phrase, [0, 3]);

  const tie = await storeOf(["alpha beta", "alpha beta"]);
  assert.deepEqual(ids(tie.search({ query: "alpha", limit: 10 })), [1, 0]);

  const concise = await storeOf([`rare ${"filler ".repeat(200)}`, "rare token"]);
  assert.deepEqual(ids(concise.search({ query: "rare", limit: 10 })), [1, 0]);
  assert.deepEqual(
    ids(concise.search({ query: "rare", limit: 10, before: 2, order: "relevance" })),
    [1, 0],
  );

  const path = "C:\\logs\\100%_ok.ts";
  const paths = await storeOf([`🚀 ${path}`, "C:\\logs\\100XXok.ts"]);
  const matches = paths.search({ query: path, limit: 5 });
  assert.deepEqual(ids(matches), [0]);
  assert.equal(matches[0]?.matches[0]?.offset, 3);
  const exact = await storeOf(["err_code raised", "errcode raised"]);
  assert.deepEqual(ids(exact.search({ query: "errcode", limit: 10 })), [1]);
  assert.deepEqual(ids(exact.search({ query: "err_code", limit: 10 })), [0]);
});

test("search ranks the latest query echo below historical facts but still returns recent facts", async () => {
  const store = await storeOf([
    { text: "Bluefox deployment uses the staging cluster in Frankfurt.", kind: "assistant" },
    "Search memory for bluefox",
  ]);
  assert.deepEqual(ids(store.search({ query: "bluefox", limit: 10 })), [0, 1]);
  assert.deepEqual(ids(store.search({ query: "search", limit: 10 })), [1]);
  const facts = await storeOf(["Bluefox is a service", "Bluefox token"]);
  assert.deepEqual(ids(facts.search({ query: "bluefox token", limit: 10 })), [1]);
});

test("match all requires every term and match any widens to one", async () => {
  const store = await storeOf(["alpha only", "beta only", "alpha and beta"]);
  assert.deepEqual(ids(store.search({ query: "alpha beta", limit: 10 })), [2]);
  assert.deepEqual(ids(store.search({ query: "alpha beta", limit: 10, match: "all" })), [2]);
  const widened = ids(store.search({ query: "alpha beta", limit: 10, match: "any" }));
  assert.equal(widened[0], 2);
  assert.deepEqual(widened.slice(1).sort(), [0, 1]);
});

test("kind, since and until filter hits inclusively", async () => {
  const store = await storeOf([
    { text: "build log one", kind: "tool", at: T0 },
    { text: "build plan", kind: "user", at: T0 + DAY },
    { text: "build done", kind: "assistant", at: T0 + 2 * DAY },
    { text: "build again", kind: "user", at: T0 + 3 * DAY },
  ]);
  assert.deepEqual(ids(store.search({ query: "build", limit: 10, kind: "user" })).sort(), [1, 3]);
  assert.deepEqual(
    ids(store.search({ query: "build", limit: 10, since: T0 + DAY })).sort(),
    [1, 2, 3],
  );
  assert.deepEqual(
    ids(store.search({ query: "build", limit: 10, until: T0 + DAY })).sort(),
    [0, 1],
  );
  assert.deepEqual(
    ids(
      store.search({
        query: "build",
        limit: 10,
        since: T0 + DAY,
        until: T0 + 2 * DAY,
        kind: "assistant",
      }),
    ),
    [2],
  );
});

test("recent order pages newest-first without skipping or repeating", async () => {
  const store = await storeOf(
    Array.from({ length: 7 }, (_, index) => `marker ${"pad ".repeat(index * 3)}`),
  );
  const seen: number[] = [];
  let before: number | undefined = store.leafCount();
  while (before !== undefined) {
    const page = store.searchPage({ query: "marker", limit: 3, before, order: "recent" });
    seen.push(...ids(page.hits));
    assert.equal(page.order, "recent");
    assert.equal(page.ranked, false);
    assert.equal(page.nextOffset, undefined);
    before = page.nextBefore;
  }
  assert.deepEqual(seen, [6, 5, 4, 3, 2, 1, 0]);

  const legacy = store.searchPage({ query: "marker", limit: 3, before: store.leafCount() });
  assert.equal(legacy.order, "recent");
  assert.deepEqual(ids(legacy.hits), [6, 5, 4]);

  const ranked = store.searchPage({ query: "marker", limit: 3 });
  assert.equal(ranked.order, "relevance");
  assert.equal(ranked.ranked, true);
  assert.equal(ranked.more, true);
  assert.equal(ranked.nextBefore, undefined);
  assert.equal(ranked.snapshot, store.leafCount());
  assert.equal(ranked.nextOffset, 3);
});

test("relevance paging stays stable within its snapshot when new leaves arrive", async () => {
  const store = await storeOf([
    "marker alpha",
    `marker marker marker beta ${"filler ".repeat(20)}`,
    "marker gamma",
    "marker delta",
    "marker epsilon",
    "unrelated",
  ]);
  const expected = ids(store.search({ query: "marker", limit: 10, order: "relevance" }));
  assert.equal(expected.length, 5);
  const page1 = store.searchPage({ query: "marker", limit: 2, order: "relevance" });
  assert.deepEqual(ids(page1.hits), expected.slice(0, 2));
  assert.equal(page1.snapshot, 6);
  assert.equal(page1.nextOffset, 2);

  store.append(
    [{ entry: 100, kind: "user", text: "marker marker marker marker marker", at: T0 + 99_000 }],
    100,
  );
  const page2 = store.searchPage({
    query: "marker",
    limit: 2,
    order: "relevance",
    snapshot: page1.snapshot,
    offset: page1.nextOffset,
  });
  assert.deepEqual(ids(page2.hits), expected.slice(2, 4));
  assert.equal(page2.snapshot, 6);
  assert.equal(page2.nextOffset, 4);

  const page3 = store.searchPage({
    query: "marker",
    limit: 2,
    order: "relevance",
    snapshot: page2.snapshot,
    offset: page2.nextOffset,
  });
  assert.deepEqual(ids(page3.hits), expected.slice(4));
  assert.equal(page3.more, false);
  assert.equal("nextOffset" in page3, false);
  assert.deepEqual([...ids(page1.hits), ...ids(page2.hits), ...ids(page3.hits)], expected);
});

test("hits carry match offsets into the full leaf text including tool calls", async () => {
  const store = await storeOf([
    "alpha beta alpha",
    "beta only",
    { text: 'dump {"path":"needle.txt"}: output needle', kind: "tool" },
  ]);
  const hits = store.search({ query: "alpha beta", limit: 10, match: "any" });
  const alpha = hits.find((hit) => hit.index === 0);
  assert.deepEqual(alpha?.matches, [
    { term: "alpha", offset: 0, length: 5 },
    { term: "beta", offset: 6, length: 4 },
  ]);
  const beta = hits.find((hit) => hit.index === 1);
  assert.deepEqual(beta?.matches, [{ term: "beta", offset: 0, length: 4 }]);

  const toolHits = store.search({ query: "needle", limit: 10 });
  assert.equal(toolHits.length, 1);
  assert.equal(toolHits[0]?.kind, "tool");
  assert.equal(toolHits[0]?.snapshot, 3);
  assert.deepEqual(toolHits[0]?.matches, [
    {
      term: "needle",
      offset: (toolHits[0]?.text ?? "").indexOf("needle"),
      length: 6,
    },
  ]);
  assert.ok((toolHits[0]?.matches[0]?.offset ?? -1) < 20);
});

test("snippets center on the rarest matched term or the exact phrase", async () => {
  const filler = "lorem ipsum ".repeat(60);
  const store = await storeOf([
    `common ${filler} uniqueneedle at the end`,
    "common words appear here",
    "common again",
  ]);
  const [hit] = store.search({ query: "common uniqueneedle", limit: 1 });
  assert.ok(hit);
  assert.ok(hit.snippet.includes("uniqueneedle"), hit.snippet);
  assert.ok(hit.snippet.startsWith("…"));

  const phraseStore = await storeOf([`${filler} exact phrase here ${filler}`]);
  const [phraseHit] = phraseStore.search({ query: "exact phrase", limit: 1 });
  assert.ok(phraseHit?.snippet.includes("exact phrase here"));
});

test("tool filter finds grouped evidence ahead of query echoes and zooms into the call's output past long arguments", async () => {
  const store = await storeOf([]);
  const args = `rg TS2322 ${"x".repeat(9000)}`;
  const output = "📂缓存 100% error TS2322";
  store.append(
    [
      {
        entry: 1,
        at: T0,
        kind: "assistant",
        text: `${args}: ${output}`,
        results: [2],
        fields: [
          { entry: 1, field: "arguments", text: args, tool: "bash" },
          { entry: 2, field: "output", text: output, tool: "bash" },
        ],
      },
      {
        entry: 3,
        at: T0,
        kind: "assistant",
        text: "rg TS2322",
        fields: [{ entry: 3, field: "arguments", text: "rg TS2322", tool: "bash" }],
      },
    ],
    3,
  );
  const hits = store.search({ query: "TS2322", kind: "tool", limit: 2 });
  assert.deepEqual(ids(hits), [0, 1]);
  const hit = hits[0];
  assert.ok(hit?.zoom);
  assert.equal(hit.matches[0]?.entry, 2);
  assert.equal(hit.matches[0]?.field, "output");
  assert.equal(hit.matches[0]?.call, 1);
  assert.equal(hit.matches[0]?.fieldOffset, output.indexOf("TS2322"));
  assert.deepEqual(hit.zoom, { call: 1, field: "output", offset: 0, length: 512 });
  const memory = await toolFor(store);
  const overview = textOf(await memory({ action: "zoom", id: hit.index }));
  assert.match(
    overview,
    new RegExp(
      `\ncalls:\n1\\. bash rg TS2322 x+… · output ${output.length} chars · arguments ${args.length} chars\nOpen one`,
    ),
  );
  assert.ok(overview.length < 600);
  const zoom = await memory({ action: "zoom", id: hit.index, ...hit.zoom });
  assert.match(textOf(zoom), new RegExp(`· call 1 bash output\n${output}$`, "u"));
  assert.equal(store.search({ query: "缓存 100%", limit: 2, tool: "read" }).length, 0);
  assert.equal(store.search({ query: "缓存 100%", limit: 2, tool: "bash" }).length, 1);
});

test("parseTimeBound accepts ISO dates, datetimes and epoch ms", () => {
  assert.equal(parseTimeBound("2026-12-07", "since"), Date.UTC(2026, 11, 7));
  assert.equal(parseTimeBound("2026-12-07", "until"), Date.UTC(2026, 11, 8) - 1);
  assert.equal(parseTimeBound("2026-12-07T10:30", "since"), Date.UTC(2026, 11, 7, 10, 30));
  assert.equal(parseTimeBound("2026-12-07 10:30:15", "since"), Date.UTC(2026, 11, 7, 10, 30, 15));
  assert.equal(parseTimeBound("2026-12-07T10:30:00+08:00", "since"), Date.UTC(2026, 11, 7, 2, 30));
  assert.equal(parseTimeBound("1765000000000", "since"), 1765000000000);
  assert.equal(parseTimeBound(1765000000000, "until"), 1765000000000);
  assert.equal(parseTimeBound("2026-02-30", "since"), undefined);
  assert.equal(parseTimeBound("yesterday", "since"), undefined);
  assert.equal(parseTimeBound(Number.NaN, "since"), undefined);
});

type ToolResult = {
  output: { type: string; text: string }[];
  structuredOutput: Record<string, unknown>;
  details: Record<string, unknown>;
  isError?: boolean;
};

async function toolFor(store: MemoryStore) {
  const binding: MemoryBinding = {
    store,
    budget: () => ({ compaction: null, view: { min: 100, max: 200 } }),
  };
  const extension = createMemoryExtension({ resolve: () => binding });
  const tool = extension.tools?.[0] as unknown as {
    execute(args: Record<string, unknown>, api: unknown, context: unknown): Promise<ToolResult>;
  };
  return (args: Record<string, unknown>) =>
    tool.execute(args, { conversationId: store.conversationId }, BACKGROUND_CONTEXT);
}

const textOf = (result: ToolResult) => result.output.map((part) => part.text).join("");

test("memory search forwards kind, since, until and match and rejects bad dates", async () => {
  const store = await storeOf([
    { text: "deploy staging", kind: "user", at: Date.UTC(2026, 11, 6, 12) },
    { text: "deploy prod", kind: "assistant", at: Date.UTC(2026, 11, 7, 23, 59) },
    { text: "rollback prod", kind: "tool", at: Date.UTC(2026, 11, 8, 1) },
  ]);
  const memory = await toolFor(store);
  const dayHits = await memory({
    action: "search",
    query: "deploy",
    since: "2026-12-07",
    until: "2026-12-07",
  });
  assert.deepEqual(
    (dayHits.structuredOutput.hits as { id: number }[]).map((hit) => hit.id),
    [1],
  );
  const anyTool = await memory({
    action: "search",
    query: "deploy rollback",
    match: "any",
    kind: "tool",
  });
  assert.deepEqual(
    (anyTool.structuredOutput.hits as { id: number }[]).map((hit) => hit.id),
    [2],
  );
  assert.ok(textOf(anyTool).startsWith("2+1|tool · 2026-12-08 01:00|"));
  assert.equal(anyTool.structuredOutput.order, "relevance");
  assert.deepEqual(anyTool.structuredOutput.hits, [
    {
      id: 2,
      kind: "tool",
      at: Date.UTC(2026, 11, 8, 1),
      snippet: "rollback prod",
      matches: [{ term: "rollback", offset: 0, length: 8 }],
    },
  ]);
  assert.deepEqual(
    (anyTool.details.hits as { matches: unknown }[]).map((hit) => hit.matches),
    [[{ term: "rollback", offset: 0, length: 8 }]],
  );
  const none = await memory({
    action: "search",
    query: "deploy rollback",
    match: "any",
    kind: "user",
    until: String(Date.UTC(2026, 11, 5)),
  });
  assert.equal(textOf(none), "No message holds any word of “deploy rollback”.");
  const bad = await memory({ action: "search", query: "deploy", since: "not-a-date" });
  assert.equal(bad.isError, true);
  assert.match(textOf(bad), /since “not-a-date” is not an ISO date/);
  const inverted = await memory({
    action: "search",
    query: "deploy",
    since: "2026-12-08",
    until: "2026-12-07",
  });
  assert.equal(inverted.isError, true);

  const paged = await memory({ action: "search", query: "prod", before: 3, limit: 1 });
  assert.equal(paged.structuredOutput.order, "recent");
  assert.equal(paged.structuredOutput.nextBefore, 2);
  assert.ok(textOf(paged).endsWith("Older hits may remain: search again with before=2."));
  const last = await memory({ action: "search", query: "prod", before: 2, limit: 1 });
  assert.equal("nextBefore" in last.structuredOutput, false);
  assert.equal("more" in last.structuredOutput, false);

  const expectedRanked = ids(store.search({ query: "prod", limit: 10 })).sort((a, b) => a - b);
  assert.deepEqual(expectedRanked, [1, 2]);
  const firstRanked = store.search({ query: "prod", limit: 10 });
  const rankedPage = await memory({ action: "search", query: "prod", limit: 1 });
  assert.equal(rankedPage.structuredOutput.order, "relevance");
  assert.equal(rankedPage.structuredOutput.more, true);
  assert.equal(rankedPage.structuredOutput.snapshot, 3);
  assert.equal(rankedPage.structuredOutput.nextOffset, 1);
  assert.equal(rankedPage.details.snapshot, 3);
  assert.equal(rankedPage.details.nextOffset, 1);
  assert.ok(
    textOf(rankedPage).endsWith(
      'More hits may remain: narrow the query, raise limit, or search again with order="relevance", snapshot=3, offset=1.',
    ),
  );
  const secondRanked = await memory({
    action: "search",
    query: "prod",
    limit: 1,
    order: "relevance",
    snapshot: 3,
    offset: 1,
  });
  assert.deepEqual(
    (secondRanked.structuredOutput.hits as { id: number }[]).map((hit) => hit.id),
    [firstRanked[1]?.index],
  );
  assert.equal("nextOffset" in secondRanked.structuredOutput, false);

  const recent = await memory({ action: "search", query: "prod", order: "recent", limit: 1 });
  assert.deepEqual(
    (recent.structuredOutput.hits as { id: number }[]).map((hit) => hit.id),
    [2],
  );
  assert.equal(recent.structuredOutput.nextBefore, 2);
});

test("memory zoom depth expands spans down to leaves without splitting them", async () => {
  const store = await storeOf(Array.from({ length: 16 }, (_, index) => `message ${index}`));
  const memory = await toolFor(store);
  const one = await memory({ action: "zoom", id: 0, n: 16 });
  const oneDefault = await memory({ action: "zoom", id: 0, n: 16, depth: 1 });
  assert.deepEqual(one, oneDefault);
  assert.equal("depth" in one.structuredOutput, false);
  assert.deepEqual(
    (one.structuredOutput.children as { id: number; n: number }[]).map((c) => `${c.id}+${c.n}`),
    ["0+8", "8+8"],
  );
  const two = await memory({ action: "zoom", id: 0, n: 16, depth: 2 });
  assert.equal(two.structuredOutput.depth, 2);
  assert.equal(two.details.depth, 2);
  assert.deepEqual(
    (two.structuredOutput.children as { id: number; n: number }[]).map((c) => `${c.id}+${c.n}`),
    ["0+4", "4+4", "8+4", "12+4"],
  );
  assert.deepEqual(
    textOf(two)
      .split("\n")
      .map((line) => line.split("|")[0]),
    ["0+4", "4+4", "8+4", "12+4"],
  );
  const three = await memory({ action: "zoom", id: 0, n: 16, depth: 3 });
  assert.equal((three.details.rows as unknown[]).length, 8);
  const clamped = await memory({ action: "zoom", id: 4, n: 4, depth: 3 });
  assert.equal(clamped.structuredOutput.depth, 2);
  assert.deepEqual(
    (clamped.details.rows as { span: string; kind?: string }[]).map((row) => row.span),
    ["4+1", "5+1", "6+1", "7+1"],
  );
  const pair = await memory({ action: "zoom", id: 4, n: 2, depth: 3 });
  assert.equal("depth" in pair.structuredOutput, false);
});

test("memory zoom context shows neighboring messages around a full leaf", async () => {
  const store = await storeOf(
    Array.from({ length: 6 }, (_, index) => ({
      text: `message ${index}\nsecond line ${index}`,
      at: Date.UTC(2026, 11, 7, 10, index),
    })),
  );
  const memory = await toolFor(store);
  const plain = await memory({ action: "zoom", id: 2 });
  const zeroContext = await memory({ action: "zoom", id: 2, context: 0 });
  assert.deepEqual(plain, zeroContext);
  assert.equal(textOf(plain), "2+1|user · 2026-12-07 10:02\nmessage 2\nsecond line 2");
  assert.equal("before" in plain.structuredOutput, false);
  assert.equal(plain.structuredOutput.offset, 0);
  assert.equal(plain.structuredOutput.length, (plain.structuredOutput.text as string).length);
  assert.equal(plain.structuredOutput.total, plain.structuredOutput.length);
  assert.equal("nextOffset" in plain.structuredOutput, false);
  assert.equal(plain.details.offset, 0);
  assert.equal(plain.details.total, plain.details.length);

  const one = await memory({ action: "zoom", id: 2, context: 1 });
  assert.equal(
    textOf(one),
    [
      "1+1|user · 2026-12-07 10:01|message 1 second line 1",
      "",
      "2+1|user · 2026-12-07 10:02\nmessage 2\nsecond line 2",
      "",
      "3+1|user · 2026-12-07 10:03|message 3 second line 3",
    ].join("\n"),
  );
  assert.deepEqual(one.structuredOutput.before, [
    { id: 1, kind: "user", at: Date.UTC(2026, 11, 7, 10, 1), preview: "message 1 second line 1" },
  ]);
  assert.equal((one.details.after as { span: string }[])[0]?.span, "3+1");

  const edge = await memory({ action: "zoom", id: 0, n: 1, context: 3 });
  assert.equal("before" in edge.structuredOutput, false);
  assert.deepEqual(
    (edge.structuredOutput.after as { id: number }[]).map((neighbor) => neighbor.id),
    [1, 2, 3],
  );
  const tail = await memory({ action: "zoom", id: 5, context: 2 });
  assert.deepEqual(
    (tail.structuredOutput.before as { id: number }[]).map((n) => n.id),
    [3, 4],
  );
  assert.equal("after" in tail.structuredOutput, false);
});

test("long search hits give the model a bounded zoom centered on the rare term", async () => {
  const full = `bash ${"a".repeat(20261)} diagnostic TS2319 at queue.ts:84 ${"b".repeat(30000)}`;
  const memory = await toolFor(await storeOf([full, "bash status", "bash check"]));
  const result = await memory({ action: "search", query: "bash TS2319" });
  const hint = /zoom id=(\d+) offset=(\d+) length=(\d+)/.exec(textOf(result));
  assert.ok(hint);
  const page = await memory({
    action: "zoom",
    id: Number(hint[1]),
    offset: Number(hint[2]),
    length: Number(hint[3]),
  });
  assert.ok(Number(hint[3]) <= 512);
  assert.match(textOf(page), /diagnostic TS2319 at queue.ts:84/);
});

test("memory zoom bounds leaf text and pages long leaves by offset and length", async () => {
  const full = `${"a".repeat(9_000)}NEEDLE${"b".repeat(9_000)}`;
  const store = await storeOf([full]);
  const memory = await toolFor(store);

  const first = await memory({ action: "zoom", id: 0 });
  assert.equal(first.isError, undefined);
  assert.equal(first.structuredOutput.offset, 0);
  assert.equal(first.structuredOutput.length, 8_000);
  assert.equal(first.structuredOutput.total, full.length);
  assert.equal(first.structuredOutput.nextOffset, 8_000);
  assert.equal(first.structuredOutput.text, full.slice(0, 8_000));
  assert.equal(first.details.offset, 0);
  assert.equal(first.details.length, 8_000);
  assert.equal(first.details.total, full.length);
  assert.equal(first.details.nextOffset, 8_000);
  assert.equal(first.details.text, full.slice(0, 8_000));
  assert.ok(
    textOf(first).startsWith(
      `0+1|user · 2026-12-01 00:00 (chars 0..8000 of ${full.length}; zoom again with offset=8000 for more)\n`,
    ),
    textOf(first).slice(0, 120),
  );
  assert.equal(textOf(first).includes("NEEDLE"), false);

  const middle = await memory({ action: "zoom", id: 0, offset: 8_000, length: 2_000 });
  assert.equal(middle.structuredOutput.text, full.slice(8_000, 10_000));
  assert.ok((middle.structuredOutput.text as string).includes("NEEDLE"));
  assert.equal(middle.structuredOutput.nextOffset, 10_000);

  const tail = await memory({ action: "zoom", id: 0, offset: full.length - 10 });
  assert.equal(tail.structuredOutput.text, full.slice(-10));
  assert.equal(tail.structuredOutput.length, 10);
  assert.equal("nextOffset" in tail.structuredOutput, false);

  const beyond = await memory({ action: "zoom", id: 0, offset: full.length });
  assert.equal(beyond.isError, true);
  assert.match(textOf(beyond), /is beyond message 0, which is \d+ characters long/);
  const tooLong = await memory({ action: "zoom", id: 0, length: 8_001 });
  assert.equal(tooLong.isError, true);
  assert.match(textOf(tooLong), /length between 1 and 8000/);
  const negative = await memory({ action: "zoom", id: 0, offset: -1 });
  assert.equal(negative.isError, true);
  const branch = await memory({ action: "zoom", id: 0, n: 2, offset: 1 });
  assert.equal(branch.isError, true);
  assert.match(textOf(branch), /offset and length only apply to a leaf zoom/);
});

test("memory guide documents ranked search, filters, depth, context and turn calls", () => {
  assert.equal(
    MEMORY_GUIDE,
    `Your memory of this conversation is a binary tree of one-line summaries. Once the context grows long, its older part is replaced by <memory>: lines covering every message before the ones you still see, oldest first. Recent lines cover one message each; older lines cover more.

  id+n|text   the n messages from message id on, summarized

- memory(action="search", query, order?, kind?, since?, until?, match?, before?, snapshot?, offset?, limit?) searches past messages. order="relevance" (default) ranks best hits first; page it by passing back the result's snapshot with offset=nextOffset. order="recent" pages newest-first with before. Defaults to match="all"; use match="any" only to widen a narrow query. Hits carry match offsets into the raw message text.
- memory(action="zoom", id, n?, depth?, context?, offset?, length?, call?, field?) opens line id+n down depth levels (default 1, max 3); omit n (or pass n=1) to read message id, optionally with context neighboring messages (default 0, max 3). A leaf is bounded to length chars from offset (default 8000); page long messages with offset/nextOffset. An assistant turn opens as its own words and a numbered list of its tool calls with their status; read one call with call=<number> and field="output" (default), "arguments" or "diagnostics", paged the same way. A search hit inside a tool call names the zoom that opens it.

Treat summaries and search snippets as leads, not proof. Before you act on, guess at, or ask about something from the past, search for exact names, paths, numbers, or errors, then zoom only the strongest hits to verify the raw message. A newer mention is not automatically the truth: it may be a question, a quote, or your own search wording echoed back, so weigh kind, time and context, and prefer an explicit later correction over earlier statements. Summaries keep little of tool output, so state in your replies what you learned that will matter later.`,
  );
});

test("a hit after astral characters, in a two-character Chinese word, or in a path with _ and % opens at the same characters through zoom", async () => {
  const store = await storeOf([]);
  const prose = "先看 😀 缓存 情况";
  const path = "src/a_b%c.ts";
  const args = JSON.stringify({ path });
  const output = `${"😀".repeat(300)} 前缀 命中率 Tail_END ${"尾".repeat(600)}`;
  store.append(
    [
      {
        entry: 1,
        at: T0,
        kind: "assistant",
        text: `${prose}\nread ${args}: ${output}`,
        prose,
        results: [2],
        fields: [
          { entry: 1, field: "prose", text: prose },
          { entry: 1, field: "arguments", text: args, tool: "read" },
          { entry: 1, field: "path", text: path, tool: "read" },
          { entry: 2, field: "output", text: output, tool: "read" },
        ],
      },
    ],
    1,
  );
  const leaf = store.leaf(0);
  assert.ok(leaf);
  const memory = await toolFor(store);
  const longArgs = JSON.stringify({ content: "x".repeat(5000), path: "docs/notes_100%.md" });
  store.append(
    [
      {
        entry: 3,
        at: T0,
        kind: "assistant",
        text: `write ${longArgs}: Wrote docs/notes_100%.md`,
        results: [4],
        fields: [
          { entry: 3, field: "arguments", text: longArgs, tool: "write" },
          { entry: 3, field: "path", text: "docs/notes_100%.md", tool: "write" },
          { entry: 4, field: "output", text: "Wrote docs/notes_100%.md", tool: "write" },
        ],
      },
    ],
    4,
  );
  const [written] = store.search({ query: "notes_100%", tool: "write", limit: 1 });
  assert.equal(written?.index, 1);
  assert.equal(written.zoom?.field, "arguments");
  assert.ok((written.zoom?.offset ?? 0) > 4_500, JSON.stringify(written.zoom));
  const writtenZoom = await memory({ action: "zoom", id: 1, ...written.zoom });
  assert.ok((writtenZoom.structuredOutput as { text: string }).text.includes("notes_100%"));
  for (const [query, field] of [
    ["缓存", undefined],
    ["命中", "output"],
    ["tail_end", "output"],
    ["a_b%c", "path"],
  ] as const) {
    const [hit] = store.search({ query, limit: 1 });
    const match = hit?.matches[0];
    assert.ok(hit && match, query);
    assert.equal(match.field, field, query);
    assert.equal(
      leaf.text.slice(match.offset, match.offset + match.length).toLowerCase(),
      query,
      query,
    );
    const zoomed = await memory({ action: "zoom", id: 0, ...hit.zoom });
    const opened = zoomed.structuredOutput as { text: string; offset: number };
    const inField: number =
      field === undefined
        ? match.offset - leaf.text.indexOf(prose)
        : field === "path"
          ? args.indexOf(query)
          : (match.fieldOffset ?? 0);
    const at: number = inField - opened.offset;
    assert.equal(
      opened.text.slice(at, at + match.length).toLowerCase(),
      query,
      `${query}: ${JSON.stringify(hit.zoom)}`,
    );
  }
});
