import assert from "node:assert/strict";
import { test } from "node:test";
import {
  beginPress,
  clampPan,
  movePress,
  releaseClosesBlank,
  zoomAt,
  zoomLimits,
} from "./image-geometry.ts";

test("pointer-anchored zoom keeps the image point under the pointer fixed", () => {
  const limits = zoomLimits(3);
  const anchor = { x: 180, y: -120 };
  const initial = { x: -40, y: 30, scale: 1.5 };
  const zoomed = zoomAt(initial, 1.6, anchor, limits);
  const driftX = anchor.x + (initial.x - anchor.x) - (anchor.x + (zoomed.x - anchor.x));
  const ratio = zoomed.scale / initial.scale;
  assert.ok(Math.abs((initial.x - anchor.x) * ratio - (zoomed.x - anchor.x)) < 1e-9);
  assert.ok(Math.abs((initial.y - anchor.y) * ratio - (zoomed.y - anchor.y)) < 1e-9);
  assert.ok(Math.abs(driftX) > 0);

  const zoomedOut = zoomAt(zoomed, 1 / 1.6, anchor, limits);
  assert.ok(Math.abs(zoomedOut.x - initial.x) < 1e-9);
  assert.ok(Math.abs(zoomedOut.y - initial.y) < 1e-9);
  assert.ok(Math.abs(zoomedOut.scale - initial.scale) < 1e-9);
});

test("zooming out to fit or below re-centers and respects zoom limits", () => {
  const limits = zoomLimits(1);
  const panned = { x: 300, y: -200, scale: 2.4 };
  const fitScale = zoomAt(panned, 0.4, { x: 200, y: 100 }, limits);
  assert.deepEqual(fitScale, { x: 0, y: 0, scale: 0.96 });
  const atMin = zoomAt(fitScale, 0.01, { x: 0, y: 0 }, limits);
  assert.deepEqual(atMin, { x: 0, y: 0, scale: limits.min });
  const atMax = zoomAt({ x: 0, y: 0, scale: 2 }, 100, { x: 0, y: 0 }, limits);
  assert.deepEqual(atMax, { x: 0, y: 0, scale: limits.max });
});

test("pan clamping keeps small images centered and lets any corner of a zoomed image leave the edges", () => {
  assert.deepEqual(
    clampPan({ x: 80, y: -40 }, { width: 200, height: 100 }, { width: 800, height: 600 }),
    {
      x: 0,
      y: 0,
    },
  );
  const viewport = { width: 800, height: 600 };
  const image = { width: 1600, height: 1200 };
  const leftEdge = clampPan({ x: 5000, y: 5000 }, image, viewport);
  assert.deepEqual(leftEdge, { x: 400, y: 300 });
  const rightEdge = clampPan({ x: -5000, y: -5000 }, image, viewport);
  assert.deepEqual(rightEdge, { x: -400, y: -300 });
});

test("only a stationary tap on blank canvas with a single pointer closes the lightbox", () => {
  const blank = beginPress(11, { x: 20, y: 20 }, true);
  assert.equal(releaseClosesBlank(movePress(blank, { x: 22, y: 21 }), 11, 1), true);

  const moved = movePress(blank, { x: 60, y: 20 });
  assert.equal(releaseClosesBlank(moved, 11, 1), false);
  const backToStart = movePress(moved, { x: 20, y: 20 });
  assert.equal(releaseClosesBlank(backToStart, 11, 1), false);

  const onImage = beginPress(12, { x: 300, y: 300 }, false);
  assert.equal(releaseClosesBlank(movePress(onImage, { x: 301, y: 300 }), 12, 1), false);

  const pinch = { ...beginPress(13, { x: 20, y: 20 }, true), pinched: true };
  assert.equal(releaseClosesBlank(pinch, 13, 1), false);
  assert.equal(releaseClosesBlank(blank, 11, 2), false);
  assert.equal(releaseClosesBlank(blank, 99, 1), false);
  assert.equal(releaseClosesBlank(undefined, 11, 1), false);
});
