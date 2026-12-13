import assert from "node:assert/strict";
import test from "node:test";
import {
  childrenOf,
  estimateTokens,
  labelOf,
  MAX_NODE_TOKENS,
  MAX_SUMMARY_TOKENS,
  MemoryForest,
  type MemoryLeafReader,
  type MemorySummaryReader,
  NO_SUMMARIES,
  nodeBody,
  nodeHead,
  nodeLine,
  nodeLines,
  type Span,
  storeLeafReader,
} from "../src/index.ts";
import { leafStore, random, SummaryMap } from "./helpers.ts";

function bruteForcePending(forest: MemoryForest, count: number): Span[] {
  const pending: Span[] = [];
  for (let size = 1; size <= count; size *= 2) {
    for (let start = 0; start + size <= count; start += size) {
      const span = { start, size };
      if (forest.node(span).state === "pending") pending.push(span);
    }
  }
  return pending;
}

function checkInvariants(forest: MemoryForest, count: number): void {
  const pending = forest.pendingSpans();
  assert.equal(forest.pendingCount(), pending.length);
  assert.deepEqual(pending.map(labelOf), bruteForcePending(forest, count).map(labelOf));
  for (let size = 1; size <= count; size *= 2) {
    for (let start = 0; start + size <= count; start += size) {
      const node = forest.node({ start, size });
      assert.equal(nodeLine(node), `${nodeHead(node)} | ${nodeBody(node)}`);
      if (node.state === "ready") {
        const limit = node.form === "summary" ? MAX_SUMMARY_TOKENS : MAX_NODE_TOKENS;
        assert.ok(estimateTokens(node.text) <= limit, labelOf(node.span));
      }
      if (size === 1) continue;
      const [left, right] = childrenOf(node.span).map((child) => forest.node(child));
      if (left?.state !== "ready" || right?.state !== "ready") {
        if (node.state === "ready") assert.equal(node.form, "summary", labelOf(node.span));
        else assert.equal(node.state, "blocked", labelOf(node.span));
      } else if (node.state === "ready" && node.form === "concat") {
        assert.equal(node.text, `${nodeLines(left)}\n${nodeLines(right)}`);
      }
    }
  }
}

test("forest nodes stay within their limits as summaries arrive out of order", () => {
  for (const seed of [1, 7, 42, 99]) {
    const next = random(seed);
    const lengths = Array.from({ length: 37 + Math.floor(next() * 40) }, () =>
      next() < 0.15 ? MAX_NODE_TOKENS + 50 + Math.floor(next() * 800) : Math.floor(next() * 140),
    );
    const store = leafStore(lengths);
    const summaries = new SummaryMap();
    const forest = new MemoryForest(storeLeafReader(store), summaries);
    checkInvariants(forest, lengths.length);
    for (let round = 0; round < 200; round++) {
      const pending = forest.pendingSpans();
      if (pending.length === 0) break;
      const pick = pending[Math.floor(next() * pending.length)];
      if (pick === undefined) break;
      summaries.set(labelOf(pick), `summary of ${labelOf(pick)} ${"要".repeat(next() * 160)}`);
      checkInvariants(forest, lengths.length);
    }
    assert.deepEqual(forest.pendingSpans(), []);
    const top = forest.node({ start: 0, size: 32 });
    assert.equal(top.state, "ready");
  }
});

test("short leaves concatenate without summaries and long ones wait for the Dreamer", () => {
  const store = leafStore([5, 5, 5, 5, MAX_NODE_TOKENS + 100, 5, 5, 5]);
  const forest = new MemoryForest(storeLeafReader(store), NO_SUMMARIES);
  const first = forest.node({ start: 0, size: 4 });
  assert.equal(first.state === "ready" ? first.form : first.state, "concat");
  assert.equal(nodeLines(first).split("\n").length, 4);
  assert.equal(forest.node({ start: 4, size: 1 }).state, "pending");
  assert.equal(forest.node({ start: 4, size: 2 }).state, "blocked");
  assert.equal(forest.node({ start: 0, size: 8 }).state, "blocked");
  assert.deepEqual(forest.pendingSpans().map(labelOf), ["4+1"]);
  assert.match(
    forest.line({ start: 4, size: 1 }),
    /^4\+1 12-01 09:04 user \| \[pending summary\] 4:词/,
  );
});

test("non-summary branches inherit child timestamps without re-reading leaves", () => {
  const store = leafStore([5, 5, MAX_NODE_TOKENS + 100, 5, 300, 300, 5, 5]);
  let leafReads = 0;
  const reader: MemoryLeafReader = {
    leafCount: () => store.status().leafCount,
    leaf: (id) => {
      leafReads++;
      return store.getLeaf(id);
    },
  };
  const summaries = new SummaryMap();
  const forest = new MemoryForest(reader, summaries);

  for (let id = 0; id < 8; id++) forest.node({ start: id, size: 1 });
  assert.equal(leafReads, 8);
  leafReads = 0;

  const concatBranch = forest.node({ start: 0, size: 2 });
  assert.equal(concatBranch.state, "ready");
  assert.equal(concatBranch.from, store.getLeaf(0)?.at);
  assert.equal(concatBranch.to, store.getLeaf(1)?.at);

  const blockedBranch = forest.node({ start: 2, size: 2 });
  assert.equal(blockedBranch.state, "blocked");
  assert.equal(blockedBranch.from, store.getLeaf(2)?.at);
  assert.equal(blockedBranch.to, store.getLeaf(3)?.at);

  const pendingBranch = forest.node({ start: 4, size: 2 });
  assert.equal(pendingBranch.state, "pending");
  assert.equal(pendingBranch.from, store.getLeaf(4)?.at);
  assert.equal(pendingBranch.to, store.getLeaf(5)?.at);

  const topBlocked = forest.node({ start: 0, size: 8 });
  assert.equal(topBlocked.state, "blocked");
  assert.equal(topBlocked.from, store.getLeaf(0)?.at);
  assert.equal(topBlocked.to, store.getLeaf(7)?.at);

  assert.equal(leafReads, 0);

  const summaryForest = new MemoryForest(reader, summaries);
  summaries.set("0+4", "summary of four");
  leafReads = 0;
  const summarized = summaryForest.node({ start: 0, size: 4 });
  assert.equal(summarized.state, "ready");
  assert.equal(leafReads, 2);
  assert.equal(summaryForest.node({ start: 0, size: 4 }), summarized);
  assert.equal(leafReads, 2);
});

test("pendingSpans and pendingCount prune blocked ancestors and cache until stamp changes", () => {
  const over = MAX_NODE_TOKENS + 100;
  const store = leafStore([over, over, over, over, over, over, over, over]);
  const summaryLookups: string[] = [];
  const inner = new SummaryMap();
  const summaries: MemorySummaryReader = {
    get version() {
      return inner.version;
    },
    summary(key) {
      summaryLookups.push(key);
      return inner.summary(key);
    },
  };
  const forest = new MemoryForest(storeLeafReader(store), summaries);

  assert.equal(forest.pendingCount(), 8);
  assert.deepEqual(forest.pendingSpans().map(labelOf), [
    "0+1",
    "1+1",
    "2+1",
    "3+1",
    "4+1",
    "5+1",
    "6+1",
    "7+1",
  ]);
  assert.deepEqual(summaryLookups, ["0+1", "1+1", "2+1", "3+1", "4+1", "5+1", "6+1", "7+1"]);

  summaryLookups.splice(0);
  assert.equal(forest.pendingCount(), 8);
  assert.deepEqual(forest.pendingSpans((span) => span.start < 2).map(labelOf), ["0+1", "1+1"]);
  assert.equal(summaryLookups.length, 0);

  inner.set("0+1", "要".repeat(300));
  inner.set("1+1", "要".repeat(300));
  assert.equal(forest.pendingCount(), 7);
  assert.deepEqual(forest.pendingSpans().map(labelOf), [
    "2+1",
    "3+1",
    "4+1",
    "5+1",
    "6+1",
    "7+1",
    "0+2",
  ]);
  assert.equal(summaryLookups.includes("0+4"), false);
  assert.equal(summaryLookups.includes("0+8"), false);
});
