import assert from "node:assert/strict";
import test from "node:test";
import { createScale, progressAt, stepTurn } from "./scale.ts";

test("panning stops at the physical ends even when the pointer is well inside the track", () => {
  const scale = createScale(2000);
  const top = scale.frame({ turn: 0, ratio: 0 }, 640).offset;
  const bottom = scale.frame({ turn: 1999, ratio: 1 }, 640).offset;
  assert.equal(scale.pan(top, 640, -5), top);
  assert.equal(scale.pan(bottom, 640, 5), bottom);
  const at = (steps: number) => scale.hit(488 - scale.pan(bottom, 640, steps)).turn;
  assert.equal(at(0), 1994);
  assert.equal(at(4), 1994);
  assert.equal(at(-0.45), 1994);
  assert.equal(at(-0.55), 1993);
  assert.equal(at(-1), 1993);
  const short = createScale(4);
  const fixed = short.frame({ turn: 2, ratio: 0.5 }, 640).offset;
  assert.equal(short.pan(fixed, 640, 100), fixed);
  assert.equal(short.pan(fixed, 640, -100), fixed);
});

test("extending a partial answer keeps the same progress at the reading line", () => {
  const anchor = { turn: 7, ratio: 0.84, measured: 0.35 };
  const at = (ratio: number) => progressAt({ turn: 7, ratio }, anchor).ratio;
  assert.equal(at(0.35), 0.84);
  assert.ok(at(0.36) > 0.84);
  assert.ok(at(0.34) < 0.84);
  assert.equal(at(1), 1);
  assert.equal(at(0), 0);
  assert.equal(progressAt({ turn: 8, ratio: 0.22 }, anchor).ratio, 0.22);
});

test("190 turns have distinct targets and interpolation never rewinds across long answers", () => {
  const scale = createScale(190);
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
  assert.equal(scale.offset(93) - scale.offset(92), 22);
  assert.equal(scale.offset(94) - scale.offset(93), scale.offset(93) - scale.offset(92));
});

test("independent rail browsing clips a million uniformly spaced turns and never changes the reading head", () => {
  const scale = createScale(1_000_000);
  const reading = { turn: 500000, ratio: 0.36 };
  const before = scale.frame(reading, 612);
  const after = scale.frame(reading, 612, before.offset + 440);
  assert.equal(after.ticks[0]?.turn, (before.ticks[0]?.turn ?? 0) - 20);
  assert.ok(after.ticks.length < 30);
  assert.equal(after.head - after.offset, before.head - before.offset);
  assert.equal(scale.frame(reading, 612, Infinity).ticks[0]?.turn, 0);
  assert.equal(scale.frame(reading, 612, -Infinity).ticks.at(-1)?.turn, 999999);
});

test("keyboard preview moves one real turn at a time and clamps at both ends", () => {
  assert.equal(stepTurn("ArrowDown", 92, 190), 93);
  assert.equal(stepTurn("PageUp", 5, 190), 0);
  assert.equal(stepTurn("Home", 92, 190), 0);
  assert.equal(stepTurn("End", 92, 190), 189);
  assert.equal(stepTurn("ArrowRight", 189, 190), 189);
  assert.equal(stepTurn("Tab", 92, 190), undefined);
});
