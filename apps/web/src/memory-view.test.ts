import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultMemoryView, memorySearchLabel } from "./memory-view.ts";

test("defaults to the forest until the active view has spans", () => {
  assert.equal(defaultMemoryView({ activeView: [] }), "forest");
  assert.equal(defaultMemoryView({ activeView: [{ label: "14+2" }] }), "active");
});

test("search hits use the leaf's canonical span label", () => {
  assert.equal(memorySearchLabel(0), "0+1");
  assert.equal(memorySearchLabel(23), "23+1");
});
