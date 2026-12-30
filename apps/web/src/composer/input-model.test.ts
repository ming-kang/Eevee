import assert from "node:assert/strict";
import test from "node:test";
import { enterAction, meter, tokenSize } from "./input-model.ts";

const enter = { shiftKey: false, metaKey: false, altKey: false, ctrlKey: false };

test("Ctrl/Cmd+Shift+Enter is normal newline without followUp branch and other keys keep semantics", () => {
  assert.equal(enterAction({ ...enter, shiftKey: true, ctrlKey: true }, false), "newline");
  assert.equal(enterAction({ ...enter, shiftKey: true, metaKey: true }, false), "newline");
  assert.equal(enterAction({ ...enter, shiftKey: true, ctrlKey: true }, true), "newline");
  assert.equal(enterAction({ ...enter, shiftKey: true }, false), "newline");
  assert.equal(enterAction(enter, false), "send");
  assert.equal(enterAction(enter, true), "newline");
  assert.equal(enterAction({ ...enter, ctrlKey: true }, true), "send");
  assert.equal(enterAction({ ...enter, altKey: true }, false), "newline");
});

test("tokenSize formats context limit compactly and meter keeps exact usage", () => {
  assert.equal(tokenSize(400_000), "400k");
  assert.equal(tokenSize(128_000), "128k");
  assert.equal(tokenSize(999), "999");
  assert.equal(tokenSize(1_500_000), "1.5M");
  assert.deepEqual(meter(180_000, { provider: "mock", id: "m1", contextWindow: 400_000 }), {
    used: 180_000,
    limit: 400_000,
    percent: 45,
  });
});
