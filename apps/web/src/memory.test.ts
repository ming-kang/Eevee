import assert from "node:assert/strict";
import test from "node:test";
import type { MemoryForestNode } from "@eevee/protocol";
import {
  activeMemoryLabels,
  groupMemoryRows,
  highlightMemorySnippet,
  memoryAncestors,
  memoryBody,
  memoryDayKey,
  memoryDreamerState,
  memoryLeafLabel,
  memoryNeighbours,
  memoryPulseKey,
  memoryRouterView,
  memoryTitle,
  parseMemoryLabel,
  stackDepth,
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

const node = (id: number, n: number, at?: number): MemoryForestNode => ({
  id,
  n,
  label: `${id}+${n}`,
  text: "",
  summarized: true,
  ...(at === undefined ? {} : { startAt: at, endAt: at }),
});

test("stack depth adds a sheet every two forest levels, capped at three", () => {
  assert.deepEqual([1, 2, 4, 8, 16, 32, 64, 1024].map(stackDepth), [0, 1, 1, 2, 2, 3, 3, 3]);
  assert.equal(stackDepth(0), 0);
});

test("titles take the first sentence and drop the kind prefix", () => {
  assert.equal(memoryTitle("查清 Today 首次编辑失败。决定放宽到 0。"), "查清 Today 首次编辑失败");
  assert.equal(memoryTitle("user: Why WAL mode? It was faster."), "Why WAL mode?");
  assert.equal(memoryTitle("Bumped v1.2 to v1.3 and shipped"), "Bumped v1.2 to v1.3 and shipped");
  assert.equal(memoryTitle("  \n "), "");
  assert.equal(memoryTitle("x".repeat(200), 10), `${"x".repeat(9)}…`);
  assert.equal(memoryBody("tool: rg -n prune"), "rg -n prune");
});

test("titles drop Markdown syntax from one-line previews", () => {
  assert.equal(
    memoryTitle("assistant: ## Testing Add node:test cases."),
    "Testing Add node:test cases",
  );
  assert.equal(
    memoryTitle("Here is a quick tour of **Demo**: - `README.md` describes it."),
    "Here is a quick tour of Demo: README.md describes it",
  );
  assert.equal(memoryTitle("- Read [the docs](https://example.com) first"), "Read the docs first");
  assert.equal(memoryTitle("Keep a - b and ask_user as is"), "Keep a - b and ask_user as is");
});

test("titles of messages kept word for word lead with their heading", () => {
  assert.equal(
    memoryTitle("## Testing\n\n- Add node:test cases.\n- Run them in CI."),
    "Testing: Add node:test cases",
  );
});

test("Router view is the compacted spans then the raw tail, grouped newest first", () => {
  const day1 = new Date(2026, 11, 10, 10).getTime();
  const day2 = new Date(2026, 11, 11, 9).getTime();
  const forest = {
    activeView: [node(0, 4, day1), node(4, 2, day2), node(6, 1, day2)],
    recent: [node(7, 1, day2), node(8, 1, day2)],
  };
  assert.deepEqual(
    memoryRouterView(forest).map((span) => span.label),
    ["0+4", "4+2", "6+1", "7+1", "8+1"],
  );
  const groups = groupMemoryRows(forest);
  assert.deepEqual(
    groups.map((group) => [group.key, group.items.map((span) => span.label)]),
    [
      ["raw", ["8+1", "7+1"]],
      [memoryDayKey(day2), ["6+1", "4+2"]],
      [memoryDayKey(day1), ["0+4"]],
    ],
  );
  assert.deepEqual(groupMemoryRows({ activeView: [], recent: [] }), []);
});

test("labels parse only aligned power-of-two spans", () => {
  assert.deepEqual(parseMemoryLabel("8+4"), { start: 8, n: 4, label: "8+4" });
  assert.equal(parseMemoryLabel("6+4"), undefined);
  assert.equal(parseMemoryLabel("0+3"), undefined);
  assert.equal(parseMemoryLabel("bad"), undefined);
});

test("breadcrumbs climb to the Router-view span that holds a child", () => {
  const view = new Set(["0+8", "8+2"]);
  assert.deepEqual(
    memoryAncestors("5+1", view).map((span) => span.label),
    ["0+8", "4+4", "4+2"],
  );
  assert.deepEqual(memoryAncestors("0+8", view), []);
  assert.deepEqual(memoryAncestors("16+1", view), []);
});

test("neighbours follow the Router view, else same-sized siblings", () => {
  const order = ["0+8", "8+2", "10+1"];
  assert.deepEqual(memoryNeighbours("8+2", order, 11), { earlier: "0+8", later: "10+1" });
  assert.deepEqual(memoryNeighbours("0+8", order, 11), { later: "8+2" });
  assert.deepEqual(memoryNeighbours("4+2", order, 11), { earlier: "2+2", later: "6+2" });
  assert.deepEqual(memoryNeighbours("6+2", order, 11), { earlier: "4+2", later: "8+2" });
  assert.deepEqual(memoryNeighbours("8+4", order, 11), { earlier: "4+4" });
});

test("pulse keys change with the forest shape and are empty without a pulse", () => {
  const pulse = {
    leafCount: 3,
    nodeCount: 4,
    pendingLeaves: 0,
    pendingMerges: 1,
    inFlight: 0,
    retrying: 0,
    failing: false,
  };
  assert.equal(memoryPulseKey(undefined), "");
  assert.notEqual(memoryPulseKey(pulse), memoryPulseKey({ ...pulse, nodeCount: 5 }));
  assert.equal(memoryPulseKey(pulse), memoryPulseKey({ ...pulse }));
});
