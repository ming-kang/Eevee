import assert from "node:assert/strict";
import { test } from "node:test";
import { routerDraftKey, ticketDraftKey } from "./drafts.ts";
import {
  readStorage,
  readStorageJson,
  removeStorage,
  removeStoragePrefix,
  writeStorage,
} from "./storage.ts";
import { clearProjectDrafts, getDraftStore } from "./use-draft.ts";
import {
  clearProjectWorkedFolds,
  rememberFold,
  storeWorkedFold,
  workedFold,
} from "./worked-folds.ts";

function withWindow(value: unknown, run: () => void) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value });
  try {
    run();
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

test("storage helpers tolerate a denied localStorage getter", () => {
  withWindow(
    {
      get localStorage() {
        throw new DOMException("Access denied", "SecurityError");
      },
    },
    () => {
      assert.equal(readStorage("draft"), null);
      assert.equal(readStorageJson("draft"), undefined);
      assert.equal(writeStorage("draft", "hello"), false);
      assert.equal(removeStorage("draft"), false);
    },
  );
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

test("rememberFold bounds folds by recency, including closed choices", () => {
  const folds = new Map([
    ["a", true],
    ["b", true],
  ]);
  rememberFold(folds, "a", false, 2);
  rememberFold(folds, "c", true, 2);
  assert.deepEqual(
    [...folds],
    [
      ["a", false],
      ["c", true],
    ],
  );
});

test("clearProjectWorkedFolds clears only the deleted project's folds from cache and storage", () => {
  const values = new Map<string, string>();
  withWindow(
    {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      },
    },
    () => {
      const deleted = JSON.stringify(["alpha", "router", "w1"]);
      const sibling = JSON.stringify(["alpha-2", "router", "w1"]);
      storeWorkedFold(deleted, true);
      storeWorkedFold(sibling, false);
      clearProjectWorkedFolds("alpha");
      assert.equal(workedFold(deleted), undefined);
      assert.equal(workedFold(sibling), false);
      assert.deepEqual(JSON.parse(values.get("eevee:worked-folds") ?? "[]"), [[sibling, false]]);
    },
  );
});

test("project cleanup discards Ticket attachments from storage and open drafts without touching a sibling", () => {
  const key = ticketDraftKey("drafts", "tk-12345678");
  const sibling = ticketDraftKey("drafts-2", "tk-12345678");
  const saved = JSON.stringify({
    text: "unsent",
    attachments: [{ kind: "inline", mimeType: "image/png", data: "AQID" }],
  });
  const entries = new Map([
    [key, saved],
    [sibling, saved],
    [routerDraftKey("drafts"), saved],
    ["eevee:draft:worker:drafts:legacy", saved],
  ]);
  withWindow(
    {
      localStorage: {
        get length() {
          return entries.size;
        },
        getItem: (k: string) => entries.get(k) ?? null,
        key: (i: number) => [...entries.keys()][i] ?? null,
        removeItem: (k: string) => entries.delete(k),
      },
    },
    () => {
      const draft = getDraftStore(key);
      assert.equal(draft.snapshot().draft.attachments.length, 1);
      clearProjectDrafts("drafts");
      assert.deepEqual([...entries.keys()], [sibling]);
      assert.equal(draft.snapshot().draft.attachments.length, 0);
    },
  );
});
