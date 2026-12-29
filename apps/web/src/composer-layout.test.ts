import assert from "node:assert/strict";
import { test } from "node:test";
import { nextComposerExpanded } from "./composer-layout.ts";
import { contextRingTone } from "./context-meter.ts";

const single = { singleLineWidth: 200, hasNewline: false, hasExtras: false };

test("the capsule expands inside the final 8px but only contracts below 88%", () => {
  for (const previous of [false, true]) {
    for (const textWidth of [176, 184, 192]) {
      assert.equal(nextComposerExpanded(previous, { ...single, textWidth }), previous);
    }
    assert.equal(nextComposerExpanded(previous, { ...single, textWidth: 192.1 }), true);
    assert.equal(nextComposerExpanded(previous, { ...single, textWidth: 175.9 }), false);
  }
});

test("empty text collapses unless there is a newline or content above the editor", () => {
  const blank = { ...single, textWidth: 0 };
  for (const previous of [false, true]) {
    assert.equal(nextComposerExpanded(previous, blank), false);
    assert.equal(nextComposerExpanded(previous, { ...blank, hasNewline: true }), true);
    assert.equal(nextComposerExpanded(previous, { ...blank, hasExtras: true }), true);
  }
});

test("resizing the capsule never makes a second measurement reverse the decision", () => {
  for (const singleLineWidth of [0, 56, 150, 460]) {
    for (const previous of [false, true]) {
      const input = { ...single, singleLineWidth, textWidth: singleLineWidth * 0.87 };
      const next = nextComposerExpanded(previous, input);
      assert.equal(nextComposerExpanded(next, input), next);
    }
  }
});

test("the context ring uses the theme until usage nears the limit", () => {
  assert.equal(contextRingTone(59, false), "soft");
  assert.equal(contextRingTone(60, false), "accent");
  assert.equal(contextRingTone(84, false), "accent");
  assert.equal(contextRingTone(85, false), "critical");
  assert.equal(contextRingTone(80, true), "critical");
});
