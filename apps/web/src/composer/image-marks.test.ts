import assert from "node:assert/strict";
import test from "node:test";
import { arrowHead, extendMark, type Mark } from "./image-marks.ts";

test("shape edits retain starting corners and replace the moving endpoint; numbers stay single", () => {
  for (const tool of ["box", "arrow", "number", "pencil"] as const) {
    const origin = { x: 10, y: 20 },
      middle = { x: 7, y: 8 },
      last = { x: 20, y: 30 };
    const mark: Mark = { tool, points: [origin] };
    extendMark(mark, middle);
    extendMark(mark, last);
    assert.deepEqual(
      mark.points,
      tool === "pencil" ? [origin, middle, last] : tool === "number" ? [last] : [origin, last],
    );
  }
});

test("arrowhead is symmetric and scales down for small selections", () => {
  const tips = arrowHead({ x: 0, y: 0 }, { x: 5, y: 0 }, 4);
  assert.ok(tips.every((t) => t.x > 0 && t.x < 5));
  assert.equal(tips[0]?.y, -(tips[1]?.y ?? 0));
});
