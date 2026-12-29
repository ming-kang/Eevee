import assert from "node:assert/strict";
import test from "node:test";
import { createScale, stepTurn } from "./scale.ts";

test("190 turns have distinct targets and interpolation never rewinds across long answers", () => {
  const heights = new Map([
    [92, 2300],
    [93, 3200],
    [94, 2450],
  ]);
  const scale = createScale(190, heights);
  let last = { head: 0, offset: Infinity };
  for (let turn = 0; turn < 190; turn++) {
    const top = scale.offset(turn);
    assert.equal(scale.hit(top).turn, turn);
    assert.ok(scale.offset(turn + 1) - top >= 20);
    for (let i = 0; i < 20; i++) {
      const frame = scale.frame({ turn, ratio: i / 20 }, 740);
      assert.ok(frame.head > last.head);
      assert.ok(frame.offset < last.offset);
      assert.ok(frame.ticks.some((tick) => tick.turn === turn));
      assert.ok(frame.ticks.length < 42);
      last = frame;
    }
  }
  assert.ok(scale.offset(94) - scale.offset(93) > scale.offset(93) - scale.offset(92));
  assert.deepEqual(scale.hit((scale.offset(94) + scale.offset(93)) / 2), { turn: 93, ratio: 0.5 });
});

test("measuring older history does not move the reading mark or adjacent loaded ticks", () => {
  const reading = { turn: 500000, ratio: 0.36 };
  const before = createScale(1_000_000, new Map([[reading.turn, 1870]])).frame(reading, 612);
  const after = createScale(
    1_000_000,
    new Map([
      [17, 2450],
      [reading.turn, 1870],
      [800000, 850],
    ]),
  ).frame(reading, 612);
  assert.equal(before.head, after.head);
  assert.deepEqual(
    before.ticks.map(({ turn, top }) => [turn, Math.round(top)]),
    after.ticks.map(({ turn, top }) => [turn, Math.round(top)]),
  );
});

test("keyboard preview moves one real turn at a time and clamps at both ends", () => {
  assert.equal(stepTurn("ArrowDown", 92, 190), 93);
  assert.equal(stepTurn("PageUp", 5, 190), 0);
  assert.equal(stepTurn("Home", 92, 190), 0);
  assert.equal(stepTurn("End", 92, 190), 189);
  assert.equal(stepTurn("ArrowRight", 189, 190), 189);
  assert.equal(stepTurn("Tab", 92, 190), undefined);
});
