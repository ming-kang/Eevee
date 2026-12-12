import assert from "node:assert/strict";
import { test } from "node:test";
import type { TranscriptItem } from "./transcript.ts";
import { activeTurnIndex, revealScrollTop, turnPreviews } from "./turn-rail-core.ts";

test("turns pair each question with the first final reply, skipping narration and work", () => {
  const items: TranscriptItem[] = [
    { kind: "date", key: "d", date: "2026-12-12" },
    { kind: "user", key: "u1", text: "Look at the **repo**" },
    { kind: "worked", key: "w1", steps: [], live: false, autoOpen: false },
    { kind: "assistant", key: "a0", text: "Checking the tests next.", interim: true },
    { kind: "assistant", key: "a1", text: "## Plan\n\n```js\nconst x = 1;\n```\nMerge env first." },
    { kind: "assistant", key: "a2", text: "Anything else?" },
    { kind: "user", key: "u2", text: "   " },
    { kind: "user", key: "u3", text: "Make tickets" },
  ];
  assert.deepEqual(turnPreviews(items), [
    { key: "u1", question: "Look at the repo", answer: "Plan: Merge env first." },
    { key: "u3", question: "Make tickets", answer: "" },
  ]);
});

test("the active turn is the last one above the reading anchor, or the last at the end", () => {
  assert.equal(activeTurnIndex([], 100, false), -1);
  assert.equal(activeTurnIndex([0, 400, 900], 50, false), 0);
  assert.equal(activeTurnIndex([0, 400, 900], 450, false), 1);
  assert.equal(activeTurnIndex([0, 400, 900], 450, true), 2);
});

test("the rail scrolls only to bring the active tick into view, centered", () => {
  assert.equal(revealScrollTop(0, 100, 40, 10), 0);
  assert.equal(revealScrollTop(0, 100, 300, 10), 255);
  assert.equal(revealScrollTop(400, 100, 30, 10), 0);
  assert.equal(revealScrollTop(400, 100, 380, 10), 335);
});
