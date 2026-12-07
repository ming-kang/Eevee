import assert from "node:assert/strict";
import { test } from "node:test";
import { filterSelectOptions, nextSelectIndex } from "./select-core.ts";

test("filterSelectOptions matches label, value, and hint case-insensitively", () => {
  const options = [
    { value: "openai", label: "OpenAI", hint: "Configured" },
    { value: "anthropic", label: "Anthropic" },
    { value: "kimi-coding", label: "Kimi For Coding", hint: "Configured" },
  ];
  assert.equal(filterSelectOptions(options, " ").length, 3);
  assert.deepEqual(
    filterSelectOptions(options, "kimi").map((item) => item.value),
    ["kimi-coding"],
  );
  assert.deepEqual(
    filterSelectOptions(options, "CONFIGURED").map((item) => item.value),
    ["openai", "kimi-coding"],
  );
  assert.deepEqual(filterSelectOptions(options, "missing"), []);
});

test("nextSelectIndex wraps on arrows and jumps on Home/End", () => {
  assert.equal(nextSelectIndex("ArrowDown", -1, 3), 0);
  assert.equal(nextSelectIndex("ArrowUp", -1, 3), 2);
  assert.equal(nextSelectIndex("ArrowDown", 2, 3), 0);
  assert.equal(nextSelectIndex("ArrowUp", 0, 3), 2);
  assert.equal(nextSelectIndex("Home", 2, 3), 0);
  assert.equal(nextSelectIndex("End", 0, 3), 2);
  assert.equal(nextSelectIndex("Enter", 0, 3), undefined);
  assert.equal(nextSelectIndex("ArrowDown", 0, 0), undefined);
});
