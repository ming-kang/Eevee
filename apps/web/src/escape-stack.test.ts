import assert from "node:assert/strict";
import { test } from "node:test";
import { createEscapeStack } from "./escape-stack.ts";

function keydown(key: string, options = {}) {
  return Object.assign(new Event("keydown", { cancelable: true }), { key, ...options });
}

test("Escape dispatches only to the topmost layer and cleans up removed layers", (t) => {
  const target = new EventTarget();
  const add = t.mock.method(target, "addEventListener");
  const remove = t.mock.method(target, "removeEventListener");
  const push = createEscapeStack(target);
  const calls: string[] = [];
  const unmountDrawer = push(() => calls.push("drawer"));
  const unmountSelect = push(() => calls.push("select"));
  const unmountPicker = push(() => calls.push("picker"));
  assert.equal(add.mock.callCount(), 1);
  assert.equal(add.mock.calls[0]?.arguments[2], true);

  const event = keydown("Escape");
  assert.equal(target.dispatchEvent(event), false);
  assert.equal(event.cancelBubble, true);
  assert.deepEqual(calls, ["picker"]);

  unmountSelect();
  unmountPicker();
  target.dispatchEvent(keydown("Escape", { repeat: true }));
  target.dispatchEvent(keydown("Escape", { isComposing: true }));
  target.dispatchEvent(keydown("Enter"));
  target.dispatchEvent(keydown("Escape"));
  assert.deepEqual(calls, ["picker", "drawer"]);

  unmountDrawer();
  unmountDrawer();
  assert.equal(remove.mock.callCount(), 1);
  assert.equal(target.dispatchEvent(keydown("Escape")), true);
  assert.deepEqual(calls, ["picker", "drawer"]);
});
