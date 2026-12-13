import assert from "node:assert/strict";
import test from "node:test";
import {
  estimateTokens,
  formatSearchResult,
  formatZoomResult,
  InMemoryLeafStore,
  MemoryForest,
  type MemoryLeaf,
  type MemoryLeafDraft,
  MemoryQueryError,
  NO_SUMMARIES,
  searchMemory,
  storeLeafReader,
  ZOOM_BUDGET_TOKENS,
  zoomMemory,
} from "../src/index.ts";

const day = (date: number, hour = 9, minute = 0) =>
  new Date(2026, 11, date, hour, minute).getTime();

function storeOf(drafts: readonly Partial<MemoryLeafDraft>[]): InMemoryLeafStore {
  const store = new InMemoryLeafStore(1);
  const leaves: MemoryLeaf[] = drafts.map((draft, id) => {
    const text = draft.text ?? `leaf ${id}`;
    return {
      entryId: id + 1,
      source: "user",
      at: day(1, 9, id),
      ticketIds: [],
      ...draft,
      text,
      id,
    };
  });
  store.appendBatch({ leaves, cursorEntryId: leaves.length, ready: true });
  return store;
}

const matched = (text: string, matches: readonly (readonly [number, number])[]) =>
  matches.map(([start, end]) => text.slice(start, end));

test("search requires every word, ignores case, and maps offsets back to the original text", () => {
  const texts = [
    "İstanbul trip: use Times New Roman 𝄞 fonts",
    "times only",
    "Roman numerals",
    "字体统一用 Times New Roman，坐标轴用毫秒",
  ];
  const store = storeOf(texts.map((text) => ({ text })));
  const result = searchMemory(store, { query: "times ROMAN" });
  assert.deepEqual(
    result.hits.map((hit) => hit.leafId),
    [3, 0],
  );
  const [chinese, turkish] = result.hits;
  assert.deepEqual(matched(texts[3] ?? "", chinese?.matches ?? []), ["Times", "Roman"]);
  assert.deepEqual(matched(texts[0] ?? "", turkish?.matches ?? []), ["Times", "Roman"]);

  const dotted = searchMemory(store, { query: "i̇stanbul 𝄞" }).hits[0];
  assert.deepEqual(matched(texts[0] ?? "", dotted?.matches ?? []), ["İstanbul", "𝄞"]);
  assert.deepEqual(
    matched(texts[3] ?? "", searchMemory(store, { query: "毫秒" }).hits[0]?.matches ?? []),
    ["毫秒"],
  );
});

test("search filters by source, Ticket, and local calendar days, and pages with a stable cursor", () => {
  const store = storeOf([
    { text: "plan", at: day(1, 23, 59) },
    { text: "report one", source: "report", ticketIds: ["tk-aaaa1111"], at: day(2, 0, 0) },
    { text: "mentions tk-aaaa1111", source: "assistant", ticketIds: ["tk-aaaa1111"], at: day(2) },
    { text: "report two", source: "report", ticketIds: ["tk-aaaa1111"], at: day(3) },
    { text: "other report", source: "report", ticketIds: ["tk-bbbb2222"], at: day(3) },
  ]);
  const ids = (input: Parameters<typeof searchMemory>[1]) =>
    searchMemory(store, input).hits.map((hit) => hit.leafId);
  assert.deepEqual(ids({ ticketId: "tk-aaaa1111", sources: ["report"] }), [3, 1]);
  assert.deepEqual(ids({ ticketId: "tk-aaaa1111", order: "oldest" }), [1, 2, 3]);
  assert.deepEqual(ids({ since: "2026-12-02", until: "2026-12-02" }), [2, 1]);
  assert.deepEqual(ids({ until: "2026-12-01" }), [0]);
  assert.deepEqual(ids({ query: "tk-aaaa" }), [3, 2, 1]);

  const first = searchMemory(store, { limit: 2 });
  assert.deepEqual(
    first.hits.map((hit) => hit.leafId),
    [4, 3],
  );
  assert.equal(first.nextCursor, 3);
  const second = searchMemory(store, { limit: 2, cursor: first.nextCursor });
  assert.deepEqual(
    second.hits.map((hit) => hit.leafId),
    [2, 1],
  );
  assert.match(formatSearchResult(first), /cursor=3/);

  assert.throws(
    () => searchMemory(store, { since: "yesterday" }),
    (error: unknown) => error instanceof MemoryQueryError && error.code === "invalid_request",
  );
  assert.throws(
    () => searchMemory(store, { since: "2026-12-03", until: "2026-12-01" }),
    MemoryQueryError,
  );
});

test("an unready store refuses queries instead of reporting no hits", () => {
  const store = new InMemoryLeafStore(1);
  const forest = new MemoryForest(storeLeafReader(store), NO_SUMMARIES);
  for (const run of [
    () => searchMemory(store, { query: "x" }),
    () => zoomMemory(store, forest, { span: "0" }),
  ])
    assert.throws(
      run,
      (error: unknown) => error instanceof MemoryQueryError && error.code === "not_ready",
    );
});

test("zooming one leaf pages long text and previews neighbors", () => {
  const long = `${"段".repeat(ZOOM_BUDGET_TOKENS)}尾巴`;
  const store = storeOf([{ text: "before" }, { text: long, ticketIds: ["tk-aaaa1111"] }, {}, {}]);
  const forest = new MemoryForest(storeLeafReader(store), NO_SUMMARIES);
  const first = zoomMemory(store, forest, { span: "1", around: 1 });
  assert.equal(first.kind, "leaf");
  if (first.kind !== "leaf") return;
  assert.equal(first.leaf.text.length, ZOOM_BUDGET_TOKENS);
  assert.equal(first.leaf.nextOffset, ZOOM_BUDGET_TOKENS);
  assert.deepEqual(
    first.before.map((item) => item.leafId),
    [0],
  );
  assert.deepEqual(
    first.after.map((item) => item.leafId),
    [2],
  );
  assert.match(formatZoomResult(first), /offset=2000/);
  const rest = zoomMemory(store, forest, { span: "1+1", offset: first.leaf.nextOffset });
  assert.equal(rest.kind === "leaf" ? rest.leaf.text : "", "尾巴");

  for (const span of ["1+2", "3+1x", "4", "0+8"])
    assert.throws(
      () => zoomMemory(store, forest, { span }),
      (error: unknown) => error instanceof MemoryQueryError && error.code === "invalid_request",
    );
});

test("zooming a branch expands the widest nodes within the budget and covers the span", () => {
  const store = storeOf(
    Array.from({ length: 64 }, (_, id) => ({
      text: `${id} ${"word ".repeat(id % 7 === 0 ? 500 : 20)}`,
    })),
  );
  const forest = new MemoryForest(storeLeafReader(store), NO_SUMMARIES);
  const result = zoomMemory(store, forest, { span: "0+64" });
  assert.equal(result.kind, "branch");
  if (result.kind !== "branch") return;
  let next = 0;
  for (const node of result.nodes) {
    const [start, size] = node.span.split("+").map(Number) as [number, number];
    assert.equal(start, next);
    next = start + size;
  }
  assert.equal(next, 64);
  const cost = result.nodes.reduce(
    (total, node) => total + estimateTokens(`${node.head} | ${node.text}`) + 1,
    0,
  );
  assert.ok(cost <= ZOOM_BUDGET_TOKENS);
  assert.ok(result.nodes.length > 2);
  assert.ok(result.nodes.some((node) => node.state === "pending" && node.span.endsWith("+1")));
  for (const node of result.nodes) {
    assert.ok(node.head.startsWith(`${node.span} `));
    assert.equal(typeof node.text, "string");
    assert.equal("line" in node, false);
    assert.equal("from" in node, false);
    assert.equal("to" in node, false);
  }
  assert.equal(
    formatZoomResult(result),
    result.nodes.map((node) => `${node.head} | ${node.text}`).join("\n"),
  );
});

test("search highlight fast path and variable-length Unicode fallback produce exact offsets", () => {
  const texts = [
    "Alpha beta ALPHA 𝄞 中文alpha",
    "prefix \u0130stanbul BETA \u0130nfo beta",
    "no match here",
    "only ref match",
  ];
  const store = storeOf([
    { text: texts[0] },
    { text: texts[1] },
    { text: texts[2] },
    { text: texts[3], ticketIds: ["tk-beef1234"] },
  ]);

  const asciiHit = searchMemory(store, { query: "alpha 𝄞 中文" }).hits[0];
  assert.equal(asciiHit?.leafId, 0);
  assert.deepEqual(matched(texts[0] ?? "", asciiHit?.matches ?? []), [
    "Alpha",
    "ALPHA",
    "𝄞",
    "中文alpha",
  ]);

  const fallbackHit = searchMemory(store, { query: "i\u0307stanbul beta i\u0307nfo" }).hits[0];
  assert.equal(fallbackHit?.leafId, 1);
  assert.deepEqual(matched(texts[1] ?? "", fallbackHit?.matches ?? []), [
    "\u0130stanbul",
    "BETA",
    "\u0130nfo",
    "beta",
  ]);

  const refHit = searchMemory(store, { query: "tk-beef1234" }).hits[0];
  assert.equal(refHit?.leafId, 3);
  assert.deepEqual(refHit?.matches, []);
});
