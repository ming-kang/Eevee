import assert from "node:assert/strict";
import { test } from "node:test";
import {
  readStorage,
  readStorageJson,
  removeStorage,
  removeStoragePrefix,
  writeStorage,
} from "./storage.ts";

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

test("removeStoragePrefix clears only keys matching the prefix", () => {
  const entries = new Map<string, string>([
    ["eevee:draft:worker:harbor:w1", '{"text":"old"}'],
    ["eevee:draft:worker:harbor:w2", '{"text":"older"}'],
    ["eevee:draft:worker:other:w1", '{"text":"keep"}'],
  ]);
  const storage = {
    get length() {
      return entries.size;
    },
    key: (index: number) => [...entries.keys()][index] ?? null,
    removeItem: (key: string) => {
      entries.delete(key);
    },
  };
  assert.equal(removeStoragePrefix("eevee:draft:worker:harbor:", storage), true);
  assert.deepEqual([...entries.keys()], ["eevee:draft:worker:other:w1"]);
});
