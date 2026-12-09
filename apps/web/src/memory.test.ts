import assert from "node:assert/strict";
import test from "node:test";
import {
  activeMemoryLabels,
  highlightMemorySnippet,
  memoryDreamerState,
  memoryLeafLabel,
} from "./memory.ts";

test("Memory marks exact active spans, not their ancestors or descendants", () => {
  const span = { id: 0, n: 2, label: "0+2", text: "", summarized: true };
  const active = activeMemoryLabels([span]);
  assert.equal(active.has("0+2"), true);
  assert.equal(active.has("0+4"), false);
  assert.equal(active.has(memoryLeafLabel(0)), false);
});

test("Dreamer state prioritizes failures and distinguishes busy, ready, and unavailable", () => {
  const ready = {
    active: true,
    failing: false,
    inFlight: 0,
    queuedLeaves: 0,
    queuedMerges: 0,
    retrying: 0,
  };
  assert.equal(memoryDreamerState(ready), "ready");
  assert.equal(memoryDreamerState({ ...ready, queuedMerges: 1 }), "busy");
  assert.equal(memoryDreamerState({ ...ready, inFlight: 1, failing: true }), "failing");
  assert.equal(memoryDreamerState({ ...ready, active: false, queuedLeaves: 1 }), "unavailable");
});

test("Memory snippets safely highlight English, CJK, and mixed identifier spellings", () => {
  const snippet = "Build 中文 with parseConfig and load_value. <tag>";
  const parts = highlightMemorySnippet(snippet, "build 中文 parse_config loadValue");
  assert.equal(parts.map(({ text }) => text).join(""), snippet);
  assert.deepEqual(
    parts.filter(({ highlighted }) => highlighted).map(({ text }) => text),
    ["Build", "中文", "parseConfig", "load_value"],
  );
  assert.deepEqual(highlightMemorySnippet("Text", ".*"), [{ text: "Text", highlighted: false }]);
});
