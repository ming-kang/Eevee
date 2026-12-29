import assert from "node:assert/strict";
import { test } from "node:test";
import { movePoint, stepPoint } from "../src/handle.ts";

const box = { x: -100, y: -30, width: 320, height: 180 };
const point = { x: 0, y: 1, step: 0.1 };

test("dragging snaps within the viewBox and leaves a fixed axis alone", () => {
  assert.deepEqual(movePoint(box, point, { x: -200, y: 189 }), { x: -100, y: 150 });
  assert.deepEqual(movePoint(box, point, { x: 13.132, y: 5.87 }), { x: 13.1, y: 5.9 });
  assert.deepEqual(movePoint(box, { ...point, axis: "x" }, { x: 2, y: 6 }), { x: 2, y: 1 });
  assert.deepEqual(movePoint(box, { ...point, axis: "y" }, { x: -9, y: 6 }), { x: 0, y: 6 });
});

test("arrows follow screen direction and shift takes ten steps", () => {
  assert.deepEqual(stepPoint(box, point, "ArrowUp", false), { x: 0, y: 0.9 });
  assert.deepEqual(stepPoint(box, point, "ArrowRight", true), { x: 1, y: 1 });
  assert.deepEqual(stepPoint(box, point, "Home", false), { x: -100, y: 1 });
  assert.deepEqual(stepPoint(box, { ...point, axis: "y" }, "End", false), { x: 0, y: 150 });
  assert.equal(stepPoint(box, point, "Enter", false), undefined);
  assert.equal(stepPoint(box, { ...point, axis: "x" }, "ArrowDown", false), undefined);
});

test("a key changes only one coordinate and End reaches a fractional last step", () => {
  const here = { x: 24, y: 16.5, step: 3 };
  const frame = { x: 0, y: 0, width: 31, height: 20 };
  assert.deepEqual(stepPoint(frame, here, "ArrowLeft", false), { x: 21, y: 16.5 });
  assert.deepEqual(stepPoint(frame, here, "End", false), { x: 31, y: 16.5 });
  assert.deepEqual(stepPoint(frame, { ...here, x: 31 }, "ArrowLeft", false), { x: 30, y: 16.5 });
  assert.deepEqual(stepPoint(frame, here, "ArrowUp", false), { x: 24, y: 15 });
  assert.deepEqual(stepPoint(frame, here, "ArrowDown", false), { x: 24, y: 18 });
  assert.deepEqual(stepPoint(frame, { ...here, x: 31 }, "ArrowLeft", true), { x: 3, y: 16.5 });
  assert.deepEqual(movePoint(frame, here, { x: 30.7, y: 19.1 }), { x: 31, y: 20 });
  assert.deepEqual(movePoint(frame, here, { x: 31, y: 20 }), { x: 31, y: 20 });
  assert.deepEqual(stepPoint(frame, { x: 2.5, y: 20, axis: "y" }, "End", false), {
    x: 2.5,
    y: 20,
  });
});
