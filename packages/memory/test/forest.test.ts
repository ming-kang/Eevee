import assert from "node:assert/strict";
import test from "node:test";
import {
  childrenOf,
  labelOf,
  MAX_NODE_TOKENS,
  MAX_SUMMARY_TOKENS,
  MemoryForest,
  NO_SUMMARIES,
  nodeLines,
  storeLeafReader,
} from "../src/index.ts";
import { leafStore, random, SummaryMap } from "./helpers.ts";

function checkInvariants(forest: MemoryForest, count: number): void {
  for (let size = 1; size <= count; size *= 2) {
    for (let start = 0; start + size <= count; start += size) {
      const node = forest.node({ start, size });
      if (node.state === "ready") {
        const limit = node.form === "summary" ? MAX_SUMMARY_TOKENS : MAX_NODE_TOKENS;
        assert.ok(node.tokens <= limit, labelOf(node.span));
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
