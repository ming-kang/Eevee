import assert from "node:assert/strict";
import test from "node:test";
import type { RouterTurnsPage } from "@eevee/protocol";
import { bindTurns, mergeWindow, tickWidth, type Viewport } from "./turns.ts";

test("message ticks distinguish body sizes beyond preview limits on a fixed nonlinear scale", () => {
  const widths = [0, 1, 5, 10, 100, 200, 1000, 10000, 100000].map(tickWidth);
  assert.ok(widths.every((width, i) => width >= 4 && width <= 18 && width > (widths[i - 1] ?? 0)));
  assert.ok(tickWidth(100) - tickWidth(0) > tickWidth(200) - tickWidth(100));
});

function page(turn: number, count = 1): RouterTurnsPage {
  return {
    conversationId: 1,
    firstEntryId: 101,
    total: 190,
    through: 2000,
    focus: turn,
    rows: Array.from({ length: count }, (_, i) => ({
      turn: turn + i,
      entryId: 101 + (turn + i) * 10,
      at: 0,
      preview: "",
      bodyLength: 0,
    })),
  };
}
const long: Viewport = {
  height: 800,
  width: 450,
  scrollHeight: 8300,
  groups: [
    {
      first: 1011,
      top: 0,
      bottom: 8300,
      users: [
        { entryId: 1011, top: 80 },
        { entryId: 1021, top: 300 },
        { entryId: 1031, top: 2600 },
        { entryId: 1041, top: 5400 },
        { entryId: 1051, top: 8100 },
      ],
    },
  ],
};

test("one indexed user calibrates a contiguous DOM window, with a 30% reading line", () => {
  const view = bindTurns(long, mergeWindow(undefined, page(93)));
  assert.equal(view.read(0).position?.turn, 91);
  assert.deepEqual(view.read(1210).position, { turn: 92, ratio: 0.5 });
  assert.deepEqual(view.read(2360).position, { turn: 93, ratio: 0 });
  assert.deepEqual(view.read(3760).position, { turn: 93, ratio: 0.5 });
  assert.deepEqual(view.read(7500).position, { turn: 95, ratio: 1 });
  assert.equal(view.read(1210).request, undefined);
  assert.equal(view.slots.get(94)?.entryId, 1041);
});

test("explicit edge choices survive a clamped jump, ordinary scrolling still reaches both ends", () => {
  const view = bindTurns({ ...long, height: 1200 }, mergeWindow(undefined, page(93)));
  assert.equal(view.read(0).position?.turn, 91);
  assert.equal(view.read(0, 92).position?.turn, 92);
  assert.equal(view.read(7100, 94).position?.turn, 95);
  const tail = bindTurns(
    {
      ...long,
      scrollHeight: 8400,
      groups: [
        {
          top: 0,
          bottom: 8400,
          first: 1971,
          users: [
            { entryId: 1971, top: 0 },
            { entryId: 1981, top: 8140 },
            { entryId: 1991, top: 8260 },
          ],
        },
      ],
    },
    mergeWindow(undefined, page(189)),
  );
  assert.equal(tail.read(7600, 188).position?.turn, 188);
  assert.equal(tail.read(7600).position?.turn, 189);
});

test("unknown history across a gap needs its own ordinal; no fake assistant turns", () => {
  const groups = [
    { top: 0, bottom: 500, first: 301, users: [{ entryId: 301, top: 0 }] },
    { top: 500, bottom: 1400, first: 961, users: [] },
    { first: 1011, top: 1400, bottom: 8300, users: [{ entryId: 1041, top: 3500 }] },
  ];
  const snapshot = { ...long, groups };
  const first = mergeWindow(undefined, page(94));
  const view = bindTurns(snapshot, first);
  assert.equal(view.read(0).request, 301);
  assert.equal(view.read(630).request, 961);
  const loaded = mergeWindow(mergeWindow(first, page(20)), page(86));
  const updated = bindTurns(snapshot, loaded);
  assert.equal(updated.read(0).position?.turn, 20);
  assert.equal(updated.read(630).position?.turn, 86);
  assert.equal(updated.slots.get(86)?.entryId, undefined);
  assert.equal(updated.read(4200).position?.turn, 94);
  assert.equal(updated.slots.size, 4);
});

test("two loaded pieces of the same answer share one range across the missing history", () => {
  const view = bindTurns(
    {
      ...long,
      groups: [
        { top: 0, bottom: 1800, first: 1021, users: [{ entryId: 1021, top: 300 }] },
        { top: 1800, bottom: 8300, first: 1026, users: [{ entryId: 1031, top: 4200 }] },
      ],
    },
    mergeWindow(undefined, page(92, 2)),
  );
  assert.equal(view.slots.size, 2);
  assert.deepEqual(view.read(2010).position, { turn: 92, ratio: 0.5 });
  assert.equal(view.slots.get(92)?.entryId, 1021);
  assert.equal(view.slots.get(92)?.end, 3960);
});

test("a page consisting of tools within an indexed reply uses its measured extent without refetching", () => {
  const view = bindTurns(
    { ...long, groups: [{ top: 0, bottom: 8300, first: 1026, users: [] }] },
    mergeWindow(undefined, page(92, 2)),
  );
  assert.equal(view.read(1200).request, undefined);
  assert.equal(view.read(1200).position?.turn, 92);
  assert.equal(view.total, 190);
  assert.ok((view.read(3000).position?.ratio ?? 0) > (view.read(1200).position?.ratio ?? 0));
});

test("a late window cannot overwrite a newer reset with the same conversation id", () => {
  const earlier = mergeWindow(undefined, page(93));
  const reset = mergeWindow(earlier, {
    ...page(0),
    firstEntryId: 2111,
    through: 2111,
    total: 1,
    rows: [{ entryId: 2111, turn: 0, at: 0, preview: "new", bodyLength: 3 }],
  });
  assert.equal(reset.byEntry.has(1031), false);
  assert.equal(mergeWindow(reset, page(93)), reset);
});
