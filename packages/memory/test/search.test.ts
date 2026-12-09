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
  subwordsOf,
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
  assert.deepEqual(subwordsOf("routerMemoryViewRatio"), ["router", "memory", "view", "ratio"]);
  assert.deepEqual(subwordsOf("OAuthToken"), ["o", "auth", "token"]);
  assert.deepEqual(subwordsOf("HTTPServer_err-code"), ["http", "server", "err", "code"]);
});

test("search matches CJK substrings and multi-fragment Chinese queries", async () => {
  const store = await storeOf(["修复登录故障", "部署完成", "登录页面的样式故障已修复"]);
  assert.deepEqual(ids(store.search({ query: "登录", limit: 10 })).sort(), [0, 2]);
  assert.deepEqual(ids(store.search({ query: "登录，故障", limit: 10 })).sort(), [0, 2]);
  assert.deepEqual(ids(store.search({ query: "修复登录", limit: 10 })), [0]);
});

test("search matches camelCase and snake_case identifiers across spellings", async () => {
  const store = await storeOf([
    "Refreshed the OAuthToken cache",
    "set routerMemoryViewRatio to 0.2",
    "the memory_view ratio is clamped",
    "nothing relevant here",
  ]);
  assert.deepEqual(ids(store.search({ query: "oauth", limit: 10 })), [0]);
  assert.deepEqual(ids(store.search({ query: "oauth_token", limit: 10 })), [0]);
  assert.deepEqual(ids(store.search({ query: "memory", limit: 10 })).sort(), [1, 2]);
  assert.deepEqual(ids(store.search({ query: "memoryView", limit: 10 })).sort(), [1, 2]);
  assert.deepEqual(ids(store.search({ query: "packages/memory/src/store.ts", limit: 10 })), []);
});

test("ranking prefers coverage, then exact phrase or terms, then BM25, then recency", async () => {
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

  const bm25 = await storeOf([`rare ${"filler ".repeat(200)}`, "rare token"]);
  assert.deepEqual(ids(bm25.search({ query: "rare", limit: 10 })), [1, 0]);
  assert.deepEqual(ids(bm25.search({ query: "rare", limit: 10, before: 2 })), [1, 0]);

  const exact = await storeOf(["err_code raised", "errcode raised"]);
  assert.deepEqual(ids(exact.search({ query: "errcode", limit: 10 })), [1, 0]);
  assert.deepEqual(ids(exact.search({ query: "err_code", limit: 10 })), [0, 1]);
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

test("before pages newest-first without skipping or repeating", async () => {
  const store = await storeOf(
    Array.from({ length: 7 }, (_, index) => `marker ${"pad ".repeat(index * 3)}`),
  );
  const seen: number[] = [];
  let before: number | undefined = store.leafCount();
  while (before !== undefined) {
    const page = store.searchPage({ query: "marker", limit: 3, before });
    seen.push(...ids(page.hits));
    assert.equal(page.ranked, false);
    before = page.nextBefore;
  }
  assert.deepEqual(seen, [6, 5, 4, 3, 2, 1, 0]);

  const ranked = store.searchPage({ query: "marker", limit: 3 });
  assert.equal(ranked.ranked, true);
  assert.equal(ranked.more, true);
  assert.equal(ranked.nextBefore, undefined);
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
  assert.equal(paged.structuredOutput.nextBefore, 2);
  assert.ok(textOf(paged).endsWith("Older hits may remain: search again with before=2."));
  const last = await memory({ action: "search", query: "prod", before: 2, limit: 1 });
  assert.equal("nextBefore" in last.structuredOutput, false);
  assert.equal("more" in last.structuredOutput, false);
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

test("memory guide documents ranked search, filters, depth and context", () => {
  assert.equal(
    MEMORY_GUIDE,
    `Your memory of this conversation is a binary tree of one-line summaries. Once the context grows long, its older part is replaced by <memory>: lines covering every message before the ones you still see, oldest first. Recent lines cover one message each; older lines cover more.

  id+n|text   the n messages from message id on, summarized

- memory(action="search", query, kind?, since?, until?, match?, before?, limit?) searches past messages and ranks best hits first (or pass before to page newest-first). Defaults to match="all"; use match="any" only to widen a narrow query.
- memory(action="zoom", id, n?, depth?, context?) opens line id+n down depth levels (default 1, max 3); omit n (or pass n=1) to read message id whole, optionally with context neighboring messages (default 0, max 3).

Treat summaries and search snippets as leads, not proof. Before you act on, guess at, or ask about something from the past, search for exact names, paths, numbers, or errors, then zoom only the strongest hits to verify the raw message. The newest mention of a thing is the truth. Summaries keep little of tool output, so state in your replies what you learned that will matter later.`,
  );
});
