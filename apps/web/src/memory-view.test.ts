import assert from "node:assert/strict";
import { test } from "node:test";
import {
  highlightMemoryMatches,
  memoryChapters,
  memoryContextPath,
  memoryHeadline,
  memoryRibbonRange,
  memoryText,
} from "./memory-view.ts";

const range = (id: number, n: number) => ({ id, n, label: `${id}+${n}` });

test("uses active chapters when present and otherwise shows the roots, newest first", () => {
  const roots = [range(0, 16), range(16, 2)];
  const activeView = [range(0, 8), range(8, 8), range(16, 1)];
  assert.deepEqual(memoryChapters({ activeView: [], roots }), [roots[1], roots[0]]);
  assert.deepEqual(memoryChapters({ activeView, roots }), [
    activeView[2],
    activeView[1],
    activeView[0],
  ]);
  assert.deepEqual(activeView, [range(0, 8), range(8, 8), range(16, 1)]);
});

test("search context reaches the leaf's parent and preserves each back step", () => {
  const data = {
    activeView: [range(0, 8), range(8, 8), range(16, 1)],
    roots: [range(0, 16), range(16, 2)],
  };
  assert.deepEqual(memoryContextPath(data, 0), [range(0, 8), range(0, 4), range(0, 2)]);
  assert.deepEqual(memoryContextPath(data, 14), [range(8, 8), range(12, 4), range(14, 2)]);
  assert.deepEqual(memoryContextPath(data, 16), [range(16, 1)]);
  assert.deepEqual(memoryContextPath(data, 17), [range(16, 2)]);
  assert.deepEqual(memoryContextPath(data, 18), []);
});

test("places both chapters and focused ranges on the same timeline", () => {
  assert.deepEqual(memoryRibbonRange(range(0, 8), 16), { left: "0%", width: "50%" });
  assert.deepEqual(memoryRibbonRange(range(8, 4), 16), { left: "50%", width: "25%" });
  assert.deepEqual(memoryRibbonRange(range(12, 4), 16), { left: "75%", width: "25%" });
  assert.deepEqual(memoryRibbonRange(range(0, 1), 0), { left: "0%", width: "0%" });
});

test("cleans role prefixes and engineering copy before deriving headlines", () => {
  const { role, text } = memoryText(
    "(not summarized yet: zoom it) Assistant: Shipped the preview. More detail follows.",
  );
  assert.equal(role, "assistant");
  assert.equal(memoryHeadline(text), "Shipped the preview");
  assert.equal(memoryHeadline(memoryText("user: 完成预览，随后开始验证。").text), "完成预览");
  assert.deepEqual(memoryText("tool: full\noutput"), { role: "tool", text: "full\noutput" });
  assert.deepEqual(memoryText("tool: tool: full output"), { role: "tool", text: "full output" });
  assert.deepEqual(memoryText("(not summarized yet: zoom it)"), { text: "" });
  assert.equal(memoryHeadline("a".repeat(100)), `${"a".repeat(84)}…`);
});

test("highlights literal, case-insensitive keywords without changing the snippet", () => {
  assert.deepEqual(
    highlightMemoryMatches("Use C++ and [draft].", "c++ [draft]")
      .filter(({ match }) => match)
      .map(({ text }) => text),
    ["C++", "[draft]"],
  );
  assert.equal(
    highlightMemoryMatches("记忆已同步，全部记忆", "记忆")
      .map(({ text }) => text)
      .join(""),
    "记忆已同步，全部记忆",
  );
});
