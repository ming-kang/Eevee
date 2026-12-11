import assert from "node:assert/strict";
import { test } from "node:test";
import { createCompositionGuard } from "./composition-guard.ts";

function clockedGuard(webkit = true) {
  let time = 1000;
  return {
    guard: createCompositionGuard({ webkit, now: () => time }),
    at(value: number) {
      time = value;
    },
  };
}

test("WebKit swallows only the Enter that directly follows compositionend", () => {
  const { guard, at } = clockedGuard();
  assert.equal(guard.swallowKeyDown("Enter"), false);
  guard.markCompositionEnd();
  at(1100);
  assert.equal(guard.swallowKeyDown("Enter"), true);
  assert.equal(guard.swallowKeyDown("Enter"), false);
});

test("any other key or a late Enter disarms the guard", () => {
  const { guard, at } = clockedGuard();
  guard.markCompositionEnd();
  assert.equal(guard.swallowKeyDown("a"), false);
  assert.equal(guard.swallowKeyDown("Enter"), false);
  guard.markCompositionEnd();
  at(1500);
  assert.equal(guard.swallowKeyDown("Enter"), false);
});

test("other engines never swallow Enter", () => {
  const { guard } = clockedGuard(false);
  guard.markCompositionEnd();
  assert.equal(guard.swallowKeyDown("Enter"), false);
});
