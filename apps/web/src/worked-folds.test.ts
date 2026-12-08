import assert from "node:assert/strict";
import { test } from "node:test";
import { clearProjectWorkedFolds, storeWorkedFold, workedFold } from "./worked-folds.ts";

test("clears only the deleted project's worked folds from cache and storage", (t) => {
  const values = new Map<string, string>();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      },
    },
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const deleted = JSON.stringify(["alpha", "router", "w1"]);
  const sibling = JSON.stringify(["alpha-2", "router", "w1"]);
  storeWorkedFold(deleted, true);
  storeWorkedFold(sibling, false);

  clearProjectWorkedFolds("alpha");

  assert.equal(workedFold(deleted), undefined);
  assert.equal(workedFold(sibling), false);
  assert.deepEqual(JSON.parse(values.get("eevee:worked-folds") ?? "[]"), [[sibling, false]]);
});
