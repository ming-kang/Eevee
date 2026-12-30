import assert from "node:assert/strict";
import test from "node:test";
import { hasThoughts, thoughtsModel } from "./thoughts-model.ts";
import type { Step } from "./timeline.ts";

function thought(publicSummary?: string, streaming = false): Step {
  return {
    key: "thought",
    kind: "thinking",
    streaming,
    publicSummary,
    get text(): string {
      throw new Error("Unclassified thinking must not be read");
    },
  };
}

test("only a live status survives without explicitly public summaries", () => {
  for (const steps of [[], [thought()], [thought(" \n "), thought()]]) {
    assert.equal(hasThoughts(steps), false);
    assert.deepEqual(thoughtsModel(steps), { streaming: false, text: "" });
  }
  const live = [thought(undefined, true)];
  assert.equal(hasThoughts(live), true);
  assert.deepEqual(thoughtsModel(live), { streaming: true, text: "" });
});

test("one public reading stream per process, skipping other steps and empty receipts", () => {
  const tool: Step = { key: "call", kind: "tool", callId: "1", name: "read", status: "done" };
  const steps = [thought(" First. "), tool, thought(), thought("Second.\nContinued.", true)];
  assert.equal(hasThoughts(steps), true);
  assert.deepEqual(thoughtsModel(steps), {
    streaming: true,
    text: "First.\n\nSecond.\nContinued.",
  });
  const done = [thought("First."), tool, thought()];
  assert.equal(hasThoughts(done), true);
  assert.deepEqual(thoughtsModel(done), { streaming: false, text: "First." });
});
