import assert from "node:assert/strict";
import { test } from "node:test";
import { plainText } from "./markdown-text.ts";

test("plain text drops Markdown syntax and code blocks", () => {
  assert.equal(
    plainText("## Plan\n\n```js\nconst x = 1;\n```\nMerge **env** first."),
    "Plan: Merge env first.",
  );
  assert.equal(
    plainText("Steps:\n- read [the docs](https://example.com)\n> 1. `npm test`"),
    "Steps: read the docs npm test",
  );
  assert.equal(plainText("| a | b |"), "a b");
});

test("a heading reads as a lead-in to the text after it", () => {
  assert.equal(plainText("## Notes\n\nChecked the tests."), "Notes: Checked the tests.");
  assert.equal(plainText("# Why WAL?\nIt was faster."), "Why WAL? It was faster.");
});

test("plain text keeps identifiers and inline symbols", () => {
  assert.equal(plainText("Call ask_user when a - b > 0"), "Call ask_user when a - b > 0");
});

test("plain text handles previews already flattened to one line", () => {
  assert.equal(plainText("## Testing Add tests."), "Testing Add tests.");
  assert.equal(
    plainText("Tour of **Demo**: - `README.md` describes it."),
    "Tour of Demo: README.md describes it.",
  );
});

test("plain text drops an unfinished code fence while streaming", () => {
  assert.equal(plainText("Here:\n```ts\nconst partial"), "Here:");
});
