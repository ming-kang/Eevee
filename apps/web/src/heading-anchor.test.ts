import assert from "node:assert/strict";
import test from "node:test";
import { headingIndexFor, outlineDepths } from "./heading-anchor.ts";

test("page anchors find headings the way GitHub names them", () => {
  const headings = [
    "Eevee",
    "快速 开始",
    "Install & run",
    "API (v2)",
    "Install & run",
    "snake_case",
  ];
  for (const [href, index] of [
    ["#eevee", 0],
    ["#快速-开始", 1],
    [`#${encodeURIComponent("快速-开始")}`, 1],
    ["#install--run", 2],
    ["#install--run-1", 4],
    ["#API-v2", 3],
    ["#snake_case", 5],
    ["#missing", -1],
    ["#%", -1],
  ] as const) {
    assert.equal(headingIndexFor(headings, href), index, href);
  }
});

test("an outline indents by nesting, not by heading level", () => {
  assert.deepEqual(outlineDepths([1, 2, 3, 2, 1]), [0, 1, 2, 1, 0]);
  assert.deepEqual(outlineDepths([2, 4, 4, 3, 2]), [0, 1, 1, 1, 0]);
});
