import assert from "node:assert/strict";
import test from "node:test";
import {
  CompactionEntry,
  type ConversationId,
  type EntryId,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import {
  canMerge,
  composeView,
  covers,
  estimateTokens,
  findLatestMemoryView,
  labelOf,
  MAX_NODE_TOKENS,
  MEMORY_VIEW_GUIDE,
  MemoryForest,
  type MemoryView,
  memoryViewOfEntry,
  parentOf,
  parseMemoryView,
  parseMemoryViewBlocks,
  renderMemoryView,
  type Span,
  spanLabels,
  storeLeafReader,
} from "../src/index.ts";
import { leafStore, random, SummaryMap } from "./helpers.ts";

const viewCost = (view: MemoryView): number =>
  view.lines.reduce((sum, line) => sum + estimateTokens(line) + 1, 0);

const spans = (...labels: string[]): Span[] =>
  labels.map((label) => {
    const [start, size] = label.split("+").map(Number);
    return { start: start ?? 0, size: size ?? 1 };
  });

function forestOf(lengths: readonly number[], summaries = new SummaryMap()): MemoryForest {
  return new MemoryForest(storeLeafReader(leafStore(lengths)), summaries);
}

function summarize(summaries: SummaryMap, ...labels: string[]): void {
  for (const label of labels) summaries.set(label, `summary ${label}`);
}

test("a rendered view parses back to its spans", () => {
  const summaries = new SummaryMap();
  summarize(summaries, "0+4");
  const forest = forestOf([500, 500, 500, 500, 20, 20], summaries);
  const view = composeView(forest, spans("0+4"), 6, { high: 10_000, low: 5_000 });
  assert.deepEqual(spanLabels(view.spans), ["0+4", "4+1", "5+1"]);
  const text = renderMemoryView(view, "Open Tickets: none\nPending Inbox: none");
  assert.match(text, /^<memory>\n0\+4 12-01 09:00–09:03 \| summary 0\+4\n4\+1 /);
  assert.match(text, /<\/memory>\n<opening>\nOpen Tickets: none\nPending Inbox: none\n<\/opening>/);
  assert.ok(text.endsWith(`\n\n${MEMORY_VIEW_GUIDE}`));
  assert.deepEqual(parseMemoryView(text), view.spans);
  assert.equal(renderMemoryView(view, " ").includes("<opening>"), false);
  assert.equal(parseMemoryView("no memory here"), undefined);
  assert.equal(parseMemoryView("<memory>\n0+1 x\n2+1 y\n</memory>"), undefined);
  assert.equal(parseMemoryView("<memory>\n1+2 x\n</memory>"), undefined);
});

test("a view under budget keeps the previous prefix and appends new leaves", () => {
  const forest = forestOf([10, 10, 10, 10, 10, 10, 10]);
  const budget = { high: 10_000, low: 5_000 };
  const extended = composeView(forest, spans("0+4", "4+1"), 7, budget);
  assert.deepEqual(spanLabels(extended.spans), ["0+4", "4+1", "5+1", "6+1"]);
  const beyond = composeView(forest, spans("0+8"), 5, budget);
  assert.deepEqual(spanLabels(beyond.spans), ["0+1", "1+1", "2+1", "3+1", "4+1"]);
  const misaligned = composeView(forest, spans("0+2", "3+1"), 5, budget);
  assert.deepEqual(spanLabels(misaligned.spans), ["0+1", "1+1", "2+1", "3+1", "4+1"]);
  assert.deepEqual(composeView(forest, undefined, 0, budget), { spans: [], lines: [] });
});

test("a view over budget folds the oldest ready pairs below the low budget", () => {
  const summaries = new SummaryMap();
  summarize(summaries, "0+2", "2+2", "4+2", "6+2", "8+2", "10+2", "12+2", "14+2");
  summarize(summaries, "0+4", "4+4", "8+4", "12+4");
  const forest = forestOf(
    Array.from({ length: 16 }, () => 300),
    summaries,
  );
  const view = composeView(forest, undefined, 16, { high: 2_000, low: 1_000 });
  assert.deepEqual(spanLabels(view.spans), ["0+8", "8+4", "12+2", "14+1", "15+1"]);
  assert.ok(viewCost(view) <= 1_000);
  assert.match(view.lines[1] ?? "", /^8\+4 12-01 09:08–12-02 09:11 \| summary 8\+4$/);
});

test("a view skips pairs whose parent is not ready yet", () => {
  const summaries = new SummaryMap();
  summarize(summaries, "2+2", "4+2", "6+2", "4+4");
  const forest = forestOf(
    Array.from({ length: 8 }, () => 300),
    summaries,
  );
  const view = composeView(forest, undefined, 8, { high: 1_000, low: 500 });
  assert.deepEqual(spanLabels(view.spans), ["0+1", "1+1", "2+2", "4+4"]);
});

test("a view replaces an oldest range that cannot fold with aligned placeholders", () => {
  const forest = forestOf([...Array.from({ length: 15 }, () => 300), 600]);
  const view = composeView(forest, undefined, 16, { high: 1_000, low: 500 });
  assert.deepEqual(spanLabels(view.spans), ["0+8", "8+4", "12+2", "14+1", "15+1"]);
  assert.match(
    view.lines[0] ?? "",
    /^0\+8 \S+ \S+ \| \[pending summary; use memory zoom 0\+8 to inspect\]$/,
  );
  assert.match(view.lines[4] ?? "", /^15\+1 \S+ \S+ assistant \| \[pending summary\] 15:词+…?$/);
  assert.ok(viewCost(view) <= 1_000);
});

test("views over random forests cover every leaf exactly once with aligned spans", () => {
  for (const seed of [3, 11, 29, 64, 101]) {
    const next = random(seed);
    const lengths = Array.from({ length: 20 + Math.floor(next() * 60) }, () =>
      next() < 0.1 ? MAX_NODE_TOKENS + 50 + Math.floor(next() * 400) : Math.floor(next() * 200),
    );
    const summaries = new SummaryMap();
    const forest = forestOf(lengths, summaries);
    let previous: readonly Span[] | undefined;
    let count = 0;
    while (count < lengths.length) {
      count = Math.min(lengths.length, count + 1 + Math.floor(next() * 12));
      for (const span of forest.pendingSpans((span) => span.start + span.size <= count)) {
        if (next() < 0.6) summaries.set(labelOf(span), `s ${"要".repeat(next() * 80)}`);
      }
      const high = Math.floor(next() * 3_000);
      const view = composeView(forest, previous, count, { high, low: Math.floor(high / 2) });
      assert.ok(covers(view.spans, count), `${seed}: ${spanLabels(view.spans).join(" ")}`);
      assert.equal(view.lines.length, view.spans.length);
      assert.deepEqual(parseMemoryView(renderMemoryView(view, undefined)), view.spans);
      previous = view.spans;
    }
  }
});

test("parseMemoryViewBlocks, memoryViewOfEntry, and findLatestMemoryView parse views in one pass", async () => {
  const summaries = new SummaryMap();
  summarize(summaries, "0+2");
  const forest = forestOf([300, 300, 20], summaries);
  const view = composeView(forest, spans("0+2"), 3, { high: 10_000, low: 5_000 });

  const withOpening = renderMemoryView(view, "Open Tickets: tk-1");
  assert.deepEqual(parseMemoryViewBlocks(withOpening), {
    spans: view.spans,
    lines: [...view.lines],
    opening: "Open Tickets: tk-1",
  });

  const withoutOpening = renderMemoryView(view, undefined);
  assert.deepEqual(parseMemoryViewBlocks(withoutOpening), {
    spans: view.spans,
    lines: [...view.lines],
  });

  assert.equal(parseMemoryViewBlocks("<memory>\n0+1 a\n2+1 b\n</memory>"), undefined);
  assert.equal(parseMemoryViewBlocks("plain text"), undefined);

  const compactionEntry: EntryRecord = {
    id: 10 as EntryId,
    conversationId: 1 as ConversationId,
    kind: CompactionEntry.kind,
    model: [{ role: "user", content: withOpening, timestamp: 1234 }],
  };
  const plainEntry: EntryRecord = {
    id: 11 as EntryId,
    conversationId: 1 as ConversationId,
    kind: "pi.user",
    model: [{ role: "user", content: withOpening, timestamp: 1235 }],
  };

  assert.equal(memoryViewOfEntry(plainEntry), undefined);
  assert.deepEqual(memoryViewOfEntry(compactionEntry), {
    entryId: 10,
    at: 1234,
    spans: view.spans,
    lines: [...view.lines],
    opening: "Open Tickets: tk-1",
  });

  const pages = [{ items: [plainEntry], next: { page: 2 } }, { items: [compactionEntry] }];
  let pageIndex = 0;
  const latest = await findLatestMemoryView(async () => pages[pageIndex++] ?? { items: [] });
  assert.deepEqual(latest, {
    entryId: 10,
    at: 1234,
    spans: view.spans,
    lines: [...view.lines],
    opening: "Open Tickets: tk-1",
  });
});

function referenceFold(forest: MemoryForest, initial: readonly Span[], low: number): Span[] {
  const result = [...initial];
  const cost = () => result.reduce((sum, span) => sum + estimateTokens(forest.line(span)) + 1, 0);
  let merged = true;
  while (merged && cost() > low) {
    merged = false;
    for (let i = 0; i + 1 < result.length; i++) {
      const left = result[i] as Span;
      const right = result[i + 1] as Span;
      if (!canMerge(left, right)) continue;
      const parent = parentOf(left);
      if (forest.node(parent).state !== "ready") continue;
      result.splice(i, 2, parent);
      merged = true;
      break;
    }
  }
  return result;
}

test("incremental fold preserves exact oldest-first merge order on cascading merges", () => {
  const summaries = new SummaryMap();
  summaries.set("0+2", "要".repeat(80));
  summaries.set("2+2", "要".repeat(80));
  summarize(summaries, "0+4", "4+2", "6+2", "4+4", "0+8");
  const forest = forestOf(
    Array.from({ length: 8 }, () => 300),
    summaries,
  );
  const initial = spans("0+2", "2+1", "3+1", "4+1", "5+1", "6+1", "7+1");
  const totalInitial = initial.reduce(
    (sum, span) => sum + estimateTokens(forest.line(span)) + 1,
    0,
  );
  for (const low of [totalInitial - 10, 1450, 1300, 900, 120, 40]) {
    const expected = referenceFold(forest, initial, low);
    const actual = composeView(forest, spans("0+2"), 8, { high: totalInitial - 1, low });
    assert.deepEqual(spanLabels(actual.spans), spanLabels(expected), `low=${low}`);
  }
  const cascaded = composeView(forest, spans("0+2"), 8, { high: 1500, low: 1300 });
  assert.deepEqual(spanLabels(cascaded.spans), ["0+4", "4+1", "5+1", "6+1", "7+1"]);
});
