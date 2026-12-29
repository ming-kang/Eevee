import assert from "node:assert/strict";
import test from "node:test";
import { extent, fraction, linePath, pieSections, plotData } from "./plot.ts";

test("charts preserve typed selection IDs, missing values and duration conversion", () => {
  const { rows, clock } = plotData({
    x: "name",
    y: "elapsed",
    selectBy: "id",
    type: "line",
    format: "duration",
    data: [
      { id: 1, name: "A", elapsed: "1:23" },
      { id: "1", name: "B", elapsed: null },
    ],
  });
  assert.equal(clock, true);
  assert.deepEqual(
    rows.map((row) => [row.id, ...row.values]),
    [
      [1, 83],
      ["1", undefined],
    ],
  );
  assert.equal(
    linePath(
      [1, 2, null, 4],
      (i) => i,
      (n) => n,
    ),
    "M0 1L1 2M3 4",
  );
});

test("plots include the origin for bars, avoid collapsed or overflowing scales and compute pie fractions", () => {
  assert.deepEqual(extent([2, 8], true), { min: 0, max: 8 });
  assert.deepEqual(extent([-2, -8], true), { min: -8, max: 0 });
  const flat = extent([4, 4]);
  assert.ok(flat.min < 4 && flat.max > 4);
  assert.equal(fraction(0, -1e308, 1e308), 0.5);
  const { rows } = plotData({
    x: "name",
    y: "n",
    type: "pie",
    data: [
      { name: "A", n: 3 },
      { name: "B", n: 1 },
    ],
  });
  assert.deepEqual(
    pieSections(rows).map((s) => [s.start, s.size]),
    [
      [0, 0.75],
      [0.75, 0.25],
    ],
  );
});
