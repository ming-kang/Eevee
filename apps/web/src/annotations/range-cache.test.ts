import assert from "node:assert/strict";
import test from "node:test";
import type { Annotation } from "@eevee/protocol";
import { editQuote } from "../composer/back-layer-model.ts";
import { emptyDraft } from "../composer/draft-model.ts";
import { createRangeCache } from "./range-cache.ts";

function fakeRange(text: string, connected = true): Range {
  return {
    commonAncestorContainer: { isConnected: connected },
    cloneRange() {
      return this;
    },
    toString() {
      return text;
    },
  } as unknown as Range;
}

const itemA: Annotation = {
  source: { kind: "ticket", ticketId: "t-1" as never, title: "T1" },
  excerpt: "同一句原话",
};

test("range cache follows editQuote replacements through quoteKey without losing range", () => {
  const cache = createRangeCache();
  const r = fakeRange("同一句原话");
  cache.remember(itemA, r);
  const draft = editQuote(emptyDraft(), itemA, "背层修改");
  const nextDraft = editQuote({ ...draft, annotations: [itemA] }, itemA, "背层修改");
  const updated = nextDraft.annotations[0];
  assert.ok(updated);
  assert.notEqual(updated, itemA);
  assert.equal(cache.rangeFor(updated), r);
});

test("two identical excerpts keep distinct ranges across removal, reorder and re-add", () => {
  const cache = createRangeCache();
  const first = { ...itemA };
  const second = { ...itemA };
  const r1 = fakeRange("同一句原话");
  const r2 = fakeRange("同一句原话");
  cache.remember(first, r1);
  cache.remember(second, r2);
  assert.notEqual(cache.rangeFor(first), cache.rangeFor(second));
  cache.prune([second]);
  assert.equal(cache.rangeFor(first), undefined);
  assert.equal(cache.rangeFor(second), r2, "surviving duplicate must keep its own range");
  const later = { ...itemA };
  assert.equal(
    cache.rangeFor(later),
    undefined,
    "a newly added same-excerpt item must not reuse an old item's range",
  );
});

test("range cache evicts disconnected or changed ranges and bounds size", () => {
  const cache = createRangeCache(3);
  const live: Annotation[] = [];
  for (let i = 0; i < 8; i++) {
    const item: Annotation = { ...itemA, excerpt: `第${i}句` };
    cache.remember(item, fakeRange(item.excerpt ?? ""));
    live.push(item);
  }
  assert.ok(cache.size() <= 3);
  const staleItem = live[live.length - 1] ?? itemA;
  cache.remember(staleItem, fakeRange("已改掉的文字"));
  assert.equal(cache.rangeFor(staleItem), undefined);
  cache.remember(staleItem, fakeRange("第7句", false));
  assert.equal(cache.rangeFor(staleItem), undefined);
  cache.clear();
  assert.equal(cache.size(), 0);
});
