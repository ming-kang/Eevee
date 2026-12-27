import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const view = readFileSync(new URL("pierre-diff-view.tsx", import.meta.url), "utf8");
const style = view.match(/const EEVEE_DIFFS_UNSAFE_CSS = `([^`]+)`/)?.[1] ?? "";

test("Pierre mixes the original diff colors once and uses distinct dark word highlights", () => {
  for (const [change, color] of [
    ["addition", "positive"],
    ["deletion", "danger"],
  ]) {
    assert.ok(style.includes(`--diffs-${change}-color-override: var(--ev-${color})`));
    assert.ok(!style.includes(`--diffs-bg-${change}-override:`));
    assert.ok(style.includes(`--diffs-bg-${change}-emphasis-override: light-dark(`));
  }
});

test("changed words keep a non-color cue when forced colors remove their backgrounds", () => {
  assert.match(
    style,
    /@media \(forced-colors: active\)\s*\{\s*\[data-diff-span\]\s*\{[^}]*outline:/,
  );
});

test("Pierre code thumbs respond to scrolling or thumb interaction, not hovering the file", () => {
  assert.doesNotMatch(style, /:host\(:hover\)/);
  assert.match(style, /\[data-scrolling\]::-webkit-scrollbar-thumb/);
  assert.match(style, /::-webkit-scrollbar-thumb:hover/);
  assert.match(style, /::-webkit-scrollbar-thumb:active/);
});
