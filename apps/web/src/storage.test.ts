import assert from "node:assert/strict";
import { test } from "node:test";
import { readStorage, readStorageJson, removeStorage, writeStorage } from "./storage.ts";

test("storage helpers tolerate a denied localStorage getter", (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      get localStorage() {
        throw new DOMException("Access denied", "SecurityError");
      },
    },
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
    else Reflect.deleteProperty(globalThis, "window");
  });
  assert.equal(readStorage("draft"), null);
  assert.equal(readStorageJson("draft"), undefined);
  assert.equal(writeStorage("draft", "hello"), false);
  assert.equal(removeStorage("draft"), false);
});

test("storage helpers preserve existing data through quota errors and malformed JSON", () => {
  const storage = {
    getItem: () => "{broken json",
    setItem: () => {
      throw new DOMException("Storage is full", "QuotaExceededError");
    },
  };
  assert.equal(writeStorage("draft", "updated", storage), false);
  assert.equal(readStorage("draft", storage), "{broken json");
  assert.equal(readStorageJson("draft", storage), undefined);
  assert.deepEqual(readStorageJson("draft", { getItem: () => '{"text":"saved"}' }), {
    text: "saved",
  });
});
