import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReadReply } from "./genui/readable.ts";
import type { TranscriptItem } from "./transcript.ts";
import {
  locateTurnPosition,
  prependedTicks,
  RAIL_FADE_LENGTH_PX,
  RAIL_FADE_RAMP_PX,
  railEdgeFades,
  revealScrollTop,
  sameKeys,
  sameTickItems,
  TurnPositionIndex,
  tickIndicesToUpdate,
  tickStateAt,
  turnDestination,
  turnPreviews,
} from "./turn-rail-core.ts";

type FakeRow = {
  key: string;
  top: number;
  height: number;
  isConnected: boolean;
  inDom: boolean;
  reads: number;
  getAttribute: (name: string) => string | null;
  getBoundingClientRect: () => { top: number; height: number };
};

type FakePanel = {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  rectTop: number;
  rows: FakeRow[];
  queries: number;
  getBoundingClientRect: () => { top: number };
  querySelectorAll: () => FakeRow[];
};

function makePanel(
  count: number,
  { clientHeight = 900, stride = 320 }: { clientHeight?: number; stride?: number } = {},
) {
  const panel: FakePanel = {
    scrollTop: 0,
    clientHeight,
    scrollHeight: count * stride,
    rectTop: 120,
    rows: [],
    queries: 0,
    getBoundingClientRect() {
      return { top: this.rectTop };
    },
    querySelectorAll() {
      this.queries++;
      return this.rows.filter((row) => row.inDom);
    },
  };
  const rows: FakeRow[] = [];
  for (let i = 0; i < count; i++) {
    const row: FakeRow = {
      key: `m-${i + 1}`,
      top: i * stride,
      height: stride * 0.7,
      isConnected: true,
      inDom: true,
      reads: 0,
      getAttribute(name) {
        return name === "data-transcript-key" ? row.key : null;
      },
      getBoundingClientRect() {
        row.reads++;
        return { top: row.top - panel.scrollTop + panel.rectTop, height: row.height };
      },
    };
    rows.push(row);
  }
  panel.rows = rows;
  const layout = () => {
    let y = 0;
    for (const row of rows) {
      if (!row.inDom) continue;
      row.top = y;
      y += row.height + 40;
    }
    panel.scrollHeight = Math.max(clientHeight, y + 600);
  };
  layout();
  return { panel, rows, layout };
}

const expectedActive = (rows: readonly FakeRow[], panel: FakePanel): number => {
  if (panel.scrollHeight - panel.scrollTop - panel.clientHeight < 8) return rows.length - 1;
  if (panel.scrollTop <= 1) return 0;
  const anchor = panel.scrollTop + panel.clientHeight * 0.3;
  let active = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row?.inDom && row.top <= anchor) active = i;
  }
  return active;
};

const totalReads = (rows: readonly FakeRow[]) => rows.reduce((sum, row) => sum + row.reads, 0);

const asPanel = (panel: FakePanel) => panel as never;

test("turn lookup picks the last tick at a shared top", () => {
  assert.equal(
    locateTurnPosition(10, 0, () => 0),
    -1,
  );
  const tops = [100, 100, 400, 900, 1600];
  const at = (anchor: number) => locateTurnPosition(anchor, tops.length, (i) => tops[i] ?? 0);
  assert.equal(at(50), 0);
  assert.equal(at(100), 1);
  assert.equal(at(850), 2);
  assert.equal(at(2000), 4);
});

test("the current turn stays clear of faded edges without jumping to the middle", () => {
  assert.equal(revealScrollTop(100, 200, 155, 24), 100);
  assert.equal(revealScrollTop(100, 200, 120, 24), 76);
  assert.equal(revealScrollTop(100, 200, 250, 24), 118);
  assert.equal(revealScrollTop(100, 200, 10, 24), 0);
  assert.equal(revealScrollTop(500, 200, 100, 24), 56);
  assert.equal(revealScrollTop(100, 60, 130, 24), 112);
});

test("a chosen question lands on the reading line even when several short turns fit above it", () => {
  const { panel, rows } = makePanel(30, { clientHeight: 780, stride: 120 });
  const index = new TurnPositionIndex();
  index.setKeys(rows.map(({ key }) => key));
  for (const position of [7, 13, 4, 24]) {
    const row = rows[position];
    assert.ok(row);
    const jump = turnDestination(row.top, 44, panel);
    assert.equal(jump.clamped, false);
    panel.scrollTop = jump.top;
    assert.equal(index.active(asPanel(panel)), position);
  }
  assert.deepEqual(turnDestination(100, 44, panel), { top: 0, clamped: true, instant: true });
  assert.equal(turnDestination(1234, 880, panel).top, 1234);
});

test("long jumps reach their turn before the highlight expires; nearby turns scroll smoothly", () => {
  const panel = { scrollTop: 900, clientHeight: 800, scrollHeight: 24000 };
  assert.equal(turnDestination(1460, 48, panel).instant, false);
  assert.equal(turnDestination(9500, 48, panel).instant, true);
  assert.equal(turnDestination(1460, 48, { ...panel, scrollTop: 15000 }).instant, true);
});

test("adjacent short turns at the end can be chosen separately until the reader scrolls", () => {
  const { panel, rows } = makePanel(30, { clientHeight: 850, stride: 80 });
  const index = new TurnPositionIndex();
  index.setKeys(rows.map(({ key }) => key));
  const row = rows[28];
  assert.ok(row);
  panel.scrollHeight = row.top + 270;
  const destination = turnDestination(row.top, 44, panel);
  assert.equal(destination.clamped, true);
  const choice = { key: row.key, top: destination.top };
  panel.scrollTop = destination.top;
  assert.equal(index.active(asPanel(panel)), 29);
  assert.equal(index.active(asPanel(panel), choice), 28);
  panel.scrollTop -= 50;
  assert.equal(index.active(asPanel(panel), choice), expectedActive(rows, panel));
});

test("prepending a page keeps the same turn in the same place in the index", () => {
  const before = [{ key: "q21" }, { key: "q22" }];
  const after = [{ key: "q19" }, { key: "q20" }, ...before];
  assert.equal(prependedTicks(before, after), 2);
  assert.equal(prependedTicks(before, [...before, { key: "q23" }]), 0);
  assert.equal(prependedTicks([], after), 0);
  assert.equal(prependedTicks(before, [{ key: "q1" }]), 0);
  const prior = 20;
  const shift = prependedTicks(before, after) * 24;
  assert.equal(revealScrollTop(prior + shift, 180, 90 + shift, 24) - shift, prior);
});

test("locateTurnPosition matches linear search on monotonic tops within bounded probes", () => {
  let seed = 42;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const tops: number[] = [];
  let y = 0;
  for (let i = 0; i < 3000; i++) {
    tops.push(y);
    y += 80 + random() * 700;
  }
  const linear = (anchor: number) => {
    let best = 0;
    tops.forEach((top, index) => {
      if (top <= anchor) best = index;
    });
    return best;
  };
  for (let trial = 0; trial < 500; trial++) {
    const anchor = random() * (y + 2000) - 500;
    const hint = Math.floor(random() * 3000);
    let probes = 0;
    const result = locateTurnPosition(
      anchor,
      tops.length,
      (position) => {
        probes++;
        return tops[position] ?? 0;
      },
      hint,
    );
    assert.equal(result, linear(anchor), `anchor=${anchor} hint=${hint}`);
    assert.ok(probes <= 30, `expected bounded probes, got ${probes}`);
  }
});

test("scroll on 3000 turns reads no DOM list and only a few rects per frame", () => {
  const { panel, rows, layout } = makePanel(3000);
  const index = new TurnPositionIndex();
  const keys = rows.map((row) => row.key);
  index.setKeys(keys);
  panel.scrollTop = 500;
  index.active(asPanel(panel));

  let maxReadsInFrame = 0;
  let readsSum = 0;
  const frames = 300;
  const queriesAtStart = panel.queries;
  for (let frame = 0; frame < frames; frame++) {
    const before = totalReads(rows);
    const maxScroll = panel.scrollHeight - panel.clientHeight;
    panel.scrollTop =
      frame < 200 ? panel.scrollTop + 180 : Math.floor(((frame - 200) / 99) * maxScroll);
    const active = index.active(asPanel(panel));
    assert.equal(active, expectedActive(rows, panel));
    assert.equal(index.keyAt(active), keys[active]);
    assert.equal(panel.queries, queriesAtStart, "scrolling must not query the DOM list");
    const used = totalReads(rows) - before;
    if (frame >= 200) maxReadsInFrame = Math.max(maxReadsInFrame, used);
    else readsSum += used;
  }
  assert.ok(maxReadsInFrame <= 30, `max reads in a jump frame was ${maxReadsInFrame}`);
  assert.ok(readsSum / 200 < 3.5, `average wheel-scroll reads was ${readsSum / 200}`);

  panel.scrollTop = 0;
  assert.equal(index.active(asPanel(panel)), 0);
  panel.scrollTop = panel.scrollHeight;
  assert.equal(index.active(asPanel(panel)), rows.length - 1);
  layout();
});

test("expanding content above, font-size scaling and layout shifts stay exact without cache rebuilds", () => {
  const { panel, rows, layout } = makePanel(2000);
  const index = new TurnPositionIndex();
  index.setKeys(rows.map((row) => row.key));
  panel.scrollTop = 150_000;
  const before = index.active(asPanel(panel));
  assert.equal(before, expectedActive(rows, panel));

  for (const row of rows.slice(0, 500)) row.height += 600;
  for (const row of rows.slice(1500)) row.height *= 1.3;
  layout();
  const queriesBefore = panel.queries;
  const expandedActive = index.active(asPanel(panel));
  assert.equal(expandedActive, expectedActive(rows, panel));
  assert.notEqual(expandedActive, before);
  assert.equal(panel.queries, queriesBefore, "live rect verification needs no DOM list rebuild");
});

test("batch insertion and missing or disconnected rows resolve to rendered turns", () => {
  const { panel, rows, layout } = makePanel(600);
  const index = new TurnPositionIndex();
  const initialKeys = rows.map((row) => row.key);
  index.setKeys(initialKeys);
  panel.scrollTop = 60_000;
  const initialActive = index.active(asPanel(panel));

  const firstRow = rows[0];
  const firstTopBefore = firstRow?.top ?? 0;
  const inserted: FakeRow[] = Array.from({ length: 120 }, (_, i) => {
    const key = `old-${i}`;
    return {
      key,
      top: 0,
      height: 200,
      isConnected: true,
      inDom: true,
      reads: 0,
      getAttribute: (name) => (name === "data-transcript-key" ? key : null),
      getBoundingClientRect() {
        return { top: this.top - panel.scrollTop + panel.rectTop, height: 200 };
      },
    };
  });
  rows.unshift(...inserted);
  layout();
  panel.scrollTop += (firstRow?.top ?? 0) - firstTopBefore;
  const allKeys = rows.map((row) => row.key);
  assert.equal(index.setKeys(allKeys), true);
  assert.equal(index.setKeys(allKeys.slice()), false);
  const afterInsert = index.active(asPanel(panel));
  assert.equal(afterInsert, 120 + initialActive);

  for (const row of rows.slice(200, 320)) row.inDom = false;
  index.markRowsChanged();
  panel.scrollTop = 200 * 240 + 120;
  const missingActive = index.active(asPanel(panel));
  assert.ok(missingActive >= 0 && missingActive < allKeys.length);
  assert.equal(rows[missingActive]?.inDom, true, "active turn should be a rendered row");

  const presentRows = rows.filter((row) => row.inDom);
  for (const row of rows) {
    if (row.inDom && row.top <= panel.scrollTop + panel.clientHeight * 0.3) {
      row.isConnected = row !== presentRows.at(-2);
    }
  }
  const fallbackActive = index.active(asPanel(panel));
  assert.ok(fallbackActive >= 0 && fallbackActive < allKeys.length);
});

test("start and end positioning prioritize bottom and track hidden or empty panels", () => {
  const { panel, rows } = makePanel(3, { clientHeight: 900, stride: 200 });
  panel.scrollHeight = 600;
  const index = new TurnPositionIndex();
  const keys = rows.map((row) => row.key);
  index.setKeys(keys);
  assert.equal(index.active(asPanel(panel)), 2, "non-scrollable conversation follows bottom turn");

  panel.scrollHeight = 5000;
  panel.scrollTop = 0;
  assert.equal(index.active(asPanel(panel)), 0);
  panel.scrollTop = 1;
  assert.equal(index.active(asPanel(panel)), 0);
  panel.scrollTop = panel.scrollHeight - panel.clientHeight - 4;
  assert.equal(index.active(asPanel(panel)), 2);

  panel.clientHeight = 0;
  const hiddenActive = index.active(asPanel(panel));
  assert.equal(hiddenActive, 2);
  assert.equal(index.keyAt(hiddenActive), keys[2]);

  index.setKeys([]);
  assert.equal(index.active(asPanel(panel)), -1);
  assert.equal(index.keyAt(-1), undefined);
});

test("tick memo keys stay stable across streaming answers and updates stay local", () => {
  assert.equal(sameKeys(["a", "b"], ["a", "b"]), true);
  assert.equal(sameKeys(["a", "b"], ["b", "a"]), false);
  const previous = [{ key: "a", question: "Q1", answer: "" }];
  assert.equal(sameTickItems(previous, [{ key: "a", question: "Q1", answer: "streamed" }]), true);
  assert.equal(sameTickItems(previous, [{ key: "a", question: "Q2", answer: "" }]), false);

  assert.deepEqual(tickStateAt(5, 5, 8), { distance: 3, current: true, tabIndex: 0 });
  assert.deepEqual(tickStateAt(4, -1, 4), { distance: 0, current: false, tabIndex: -1 });
  assert.deepEqual(tickStateAt(0, -1, -1), { distance: 1, current: false, tabIndex: 0 });

  let seed = 7;
  const nextInt = (n: number) => {
    seed = (seed * 1103515245 + 12345) >>> 0;
    return seed % n;
  };
  const count = 3000;
  for (let round = 0; round < 100; round++) {
    const prev = { active: nextInt(20) - 2, focus: nextInt(20) - 2 };
    const next = { active: nextInt(3000), focus: nextInt(3000) };
    const changed: number[] = [];
    for (let i = 0; i < count; i++) {
      const a = tickStateAt(i, prev.active, prev.focus);
      const b = tickStateAt(i, next.active, next.focus);
      if (a.distance !== b.distance || a.current !== b.current || a.tabIndex !== b.tabIndex) {
        changed.push(i);
      }
    }
    const updates = tickIndicesToUpdate(prev, next, count);
    for (const index of changed) assert.ok(updates.includes(index));
    assert.ok(updates.length <= 24, `too many tick updates: ${updates.length}`);
  }
});

test("railEdgeFades fades only edges with hidden content and ramps continuously", () => {
  const view = 240;
  const content = 960;
  assert.deepEqual(railEdgeFades(0, view, view + 2), { top: 0, bottom: 0 });
  assert.deepEqual(railEdgeFades(0, 0, content), { top: 0, bottom: 0 });

  const atTop = railEdgeFades(0, view, content);
  assert.equal(atTop.top, 0);
  assert.equal(atTop.bottom, RAIL_FADE_LENGTH_PX);

  const mid = railEdgeFades(360, view, content);
  assert.equal(mid.top, RAIL_FADE_LENGTH_PX);
  assert.equal(mid.bottom, RAIL_FADE_LENGTH_PX);

  const atBottom = railEdgeFades(content - view, view, content);
  assert.equal(atBottom.top, RAIL_FADE_LENGTH_PX);
  assert.equal(atBottom.bottom, 0);

  const maxTop = content - view;
  const rampStart = railEdgeFades(maxTop, view, content).bottom;
  assert.equal(rampStart, 0);
  const rampFull = railEdgeFades(maxTop - RAIL_FADE_RAMP_PX, view, content).bottom;
  const rampQuarter = railEdgeFades(maxTop - RAIL_FADE_RAMP_PX / 4, view, content).bottom;
  const rampHalf = railEdgeFades(maxTop - RAIL_FADE_RAMP_PX / 2, view, content).bottom;
  assert.equal(rampQuarter, rampFull / 4);
  assert.equal(rampHalf, rampFull / 2);
  assert.ok(rampStart < rampQuarter && rampQuarter < rampHalf && rampHalf < rampFull);

  assert.deepEqual(railEdgeFades(-12, view, content), atTop);
  assert.deepEqual(railEdgeFades(9999, view, content), { top: RAIL_FADE_LENGTH_PX, bottom: 0 });
});

test("turnPreviews re-parses only the streaming tail reply instead of all completed turns", () => {
  const turns = 500;
  const base: TranscriptItem[] = [];
  for (let i = 0; i < turns; i++) {
    base.push({ kind: "user", key: `u-${i}`, text: `Question **${i}**` });
    base.push({
      kind: "assistant",
      key: `a-${i}`,
      text: `Reply with [link](https://example.com/${i})`,
    });
  }
  let reads = 0;
  const read: ReadReply = ({ text }) => {
    reads++;
    return [{ kind: "markdown", text }];
  };
  const initial = turnPreviews(base, read);
  assert.equal(initial.length, turns);
  assert.equal(reads, turns);

  let items = base;
  for (let chunk = 1; chunk <= 40; chunk++) {
    const last = items.at(-1);
    if (last?.kind !== "assistant") throw new Error("expected assistant tail");
    items = [...items.slice(0, -1), { ...last, text: `${last.text} t${chunk}` }];
    const previews = turnPreviews(items, read);
    assert.equal(reads, turns + chunk, "completed replies must come from cache during streaming");
    assert.equal(previews[0]?.answer, "Reply with link");
    assert.ok(previews[turns - 1]?.answer.endsWith(`t${chunk}`));
  }
  turnPreviews([...items], read);
  assert.equal(reads, turns + 40, "shared messages reuse their previews");
  const localized = turnPreviews(items.slice(0, 2), () => [{ kind: "markdown", text: "已完成" }]);
  assert.equal(localized[0]?.answer, "已完成");
});
