import assert from "node:assert/strict";
import test from "node:test";
import { placeNoteEditor, placeToolbar, type RectBox } from "./placement.ts";

function box(left: number, top: number, right: number, bottom: number): RectBox {
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

const bounds = box(100, 60, 700, 660);

test("selection toolbar stays close to the selection and flips below near the top", () => {
  const bar = { width: 170, height: 36 };
  const normal = placeToolbar(box(200, 200, 320, 230), bar, bounds);
  assert.equal(normal.top, 200 - 36 - 8);
  assert.equal(normal.left, 200);

  const nearTop = placeToolbar(box(200, 70, 300, 100), bar, bounds);
  assert.equal(nearTop.top, 100 + 8);
});

test("selection toolbar clamps horizontally and never drops below reading bounds over composer", () => {
  const bar = { width: 170, height: 36 };
  const rightEdge = placeToolbar(box(640, 300, 695, 330), bar, bounds);
  assert.ok(rightEdge.left + bar.width <= bounds.right);
  assert.ok(rightEdge.left >= bounds.left);

  const tight = box(100, 100, 500, 150);
  const smallBar = { width: 170, height: 36 };
  const fitted = placeToolbar(box(120, 108, 300, 140), smallBar, tight);
  assert.ok(fitted.top >= tight.top);
  assert.ok(fitted.top + smallBar.height <= tight.bottom);

  const shortSpace = box(100, 100, 500, 160);
  const aboveShort = placeToolbar(box(120, 112, 300, 148), smallBar, shortSpace);
  assert.ok(aboveShort.top + smallBar.height <= shortSpace.bottom);
  assert.ok(aboveShort.top >= shortSpace.top);
});

test("note editor prefers below the passage, flips above near bottom and stays inside left/right", () => {
  const editor = { width: 300, height: 110 };
  const below = placeNoteEditor(box(180, 140, 380, 170), editor, bounds);
  assert.equal(below.top, 170 + 6);

  const nearBottom = placeNoteEditor(box(560, 560, 690, 640), editor, bounds);
  assert.equal(nearBottom.top, 560 - 110 - 6);
  assert.ok(nearBottom.left + editor.width <= bounds.right);
});
