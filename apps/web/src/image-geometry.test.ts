import assert from "node:assert/strict";
import { test } from "node:test";
import { clampPan } from "./image-geometry.ts";

const viewport = { width: 400, height: 400 };

test("panning stops once the zoomed image edge meets the viewport edge", () => {
  const image = { width: 800, height: 500 };
  assert.deepEqual(clampPan({ x: 120, y: -30 }, image, viewport), { x: 120, y: -30 });
  assert.deepEqual(clampPan({ x: 250, y: -80 }, image, viewport), { x: 200, y: -50 });
  assert.deepEqual(clampPan({ x: -250, y: 80 }, image, viewport), { x: -200, y: 50 });
});

test("an axis that fits inside the viewport stays centered", () => {
  assert.deepEqual(clampPan({ x: 80, y: -80 }, { width: 400, height: 300 }, viewport), {
    x: 0,
    y: 0,
  });
});
