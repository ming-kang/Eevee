import assert from "node:assert/strict";
import test from "node:test";
import { messageNeighbors, previewTurns, scrub, WheelSequence } from "./browse.ts";

test("messages never backfill a missing neighbor at the edge", () => {
  assert.deepEqual(messageNeighbors(0, 10), [0, 1]);
  assert.deepEqual(messageNeighbors(4, 10), [3, 4, 5]);
  assert.deepEqual(messageNeighbors(9, 10), [8, 9]);
});

test("continuous wheel movement preserves touchpad fractions and owns momentum across regions", () => {
  const seq = new WheelSequence();
  assert.equal(seq.step("rail", -15, 0, 10, true), -0.15);
  assert.equal(seq.step("body", -30, 0, 45, true), 0);
  assert.equal(seq.step("body", -30, 0, 210, true), undefined);
});

test("a wheel sequence belongs to one surface until idle or explicit takeover", () => {
  const seq = new WheelSequence();
  assert.equal(seq.step("body", 120, 0, 50), undefined);
  assert.equal(seq.step("rail", 110, 0, 170), 0);
  assert.equal(seq.step("rail", 110, 0, 300), 0);
  assert.equal(seq.step("rail", 110, 0, 460), 1);
  assert.equal(seq.step("body", -25, 0, 490), 0);
  seq.reset();
  assert.equal(seq.step("body", -35, 0, 500), undefined);
});

test("individual wheel notches step one turn and fractional input accumulates per gesture", () => {
  const seq = new WheelSequence();
  for (let i = 0; i < 20; i++) assert.equal(seq.step("rail", -110, 0, i * 15), -1);
  for (let i = 0; i < 19; i++) assert.equal(seq.step("rail", -5, 0, 300 + i * 5), 0);
  assert.equal(seq.step("rail", -5, 0, 400), -1);
  assert.equal(seq.step("rail", 3, 1, 490), 1);
  assert.equal(seq.step("rail", 1, 2, 660), 10);
  assert.equal(seq.step("rail", -55, 0, 710), 0);
  assert.equal(seq.step("rail", -55, 0, 880), 0);
  for (let i = 0; i < 9; i++) assert.equal(seq.step("rail", 10, 0, 1200 + i * 10), 0);
  assert.equal(seq.step("rail", 10, 0, 1290), 1);
});

test("preview windows keep the current turn central except at the ends and never invent neighbors", () => {
  assert.deepEqual(previewTurns(13, 2000, 5), [11, 12, 13, 14, 15]);
  assert.deepEqual(previewTurns(0, 2000, 5), [0, 1, 2, 3, 4]);
  assert.deepEqual(previewTurns(1999, 2000, 3), [1997, 1998, 1999]);
  assert.deepEqual(previewTurns(1, 2, 5), [0, 1]);
});

test("scrubbing previews from the grabbed tick to both ends without moving on a click", () => {
  const held = { start: 120, turn: 785 };
  assert.equal(scrub(held, 124, 780, 2000), 785);
  assert.equal(scrub(held, 12, 780, 2000), 0);
  assert.equal(scrub(held, 444, 780, 2000), 1392);
  assert.equal(scrub(held, 768, 780, 2000), 1999);
  assert.equal(scrub(held, 120, 780, 4), 3);
});
