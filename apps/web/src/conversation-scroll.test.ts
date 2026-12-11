import assert from "node:assert/strict";
import { test } from "node:test";
import { followCooledDown, isPinnedToBottom, isScrollUpKey } from "./conversation-scroll.ts";

test("the tail stays pinned within 40px of the bottom", () => {
  const at = (scrollTop: number) =>
    isPinnedToBottom({ scrollHeight: 1000, scrollTop, clientHeight: 200 });
  assert.equal(at(800), true);
  assert.equal(at(760), true);
  assert.equal(at(759), false);
  assert.equal(isPinnedToBottom({ scrollHeight: 150, scrollTop: 0, clientHeight: 200 }), true);
});

test("follow waits 150ms after the user scrolls up", () => {
  assert.equal(followCooledDown(-Infinity, 0), true);
  assert.equal(followCooledDown(1000, 1150), false);
  assert.equal(followCooledDown(1000, 1151), true);
});

test("only upward navigation keys count as scrolling up", () => {
  for (const key of ["ArrowUp", "PageUp", "Home"]) assert.equal(isScrollUpKey(key), true);
  for (const key of ["ArrowDown", "PageDown", "End", " ", "a"])
    assert.equal(isScrollUpKey(key), false);
});
