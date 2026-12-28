import assert from "node:assert/strict";
import { test } from "node:test";
import { routerDraftKey } from "./drafts.ts";
import {
  readStorage,
  readStorageJson,
  removeStorage,
  removeStoragePrefix,
  writeStorage,
} from "./storage.ts";
import { projectA, projectB } from "./test-projects.ts";
import {
  clearProjectPositions,
  positionKey,
  readPosition,
  savePosition,
} from "./transcript-position.ts";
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

test("reading anchors keep only a stable row and offset per project and conversation", () => {
  const entries = new Map<string, string>();
  const localStorage = {
    get length() {
      return entries.size;
    },
    key: (i: number) => [...entries.keys()][i] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  };
  withWindow({ localStorage }, () => {
    const router = positionKey(projectA, 1);
    const worker = positionKey(projectA, 14);
    const other = positionKey(projectB, 1);
    for (const key of ["streaming", "gap:13:20", "-1:0", "question:not-an-id"]) {
      localStorage.setItem(router, JSON.stringify({ key, offset: 2 }));
      assert.equal(readPosition(router), undefined);
    }
    const anchor = { key: "110:2", offset: -3.5 };
    savePosition(router, anchor);
    savePosition(worker, { key: "41:0", offset: 12 });
    savePosition(other, { key: "question:q-4", offset: 9 });
    assert.deepEqual(readPosition(router), anchor);
    savePosition(router);
    assert.equal(readPosition(router), undefined);
    assert.equal(readPosition(worker)?.key, "41:0");
    clearProjectPositions(projectA);
    assert.equal(readPosition(worker), undefined);
    assert.equal(readPosition(other)?.key, "question:q-4");
  });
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
      const deleted = JSON.stringify([projectA, "router", "w1"]);
      const sibling = JSON.stringify([projectB, "router", "w1"]);
      storeWorkedFold(deleted, true);
      storeWorkedFold(sibling, false);
      clearProjectWorkedFolds(projectA);
      assert.equal(workedFold(deleted), undefined);
      assert.equal(workedFold(sibling), false);
      assert.deepEqual(JSON.parse(values.get("eevee:worked-folds") ?? "[]"), [[sibling, false]]);
    },
  );
});

test("project cleanup discards Router attachments from storage and open drafts without touching a sibling", () => {
  const key = routerDraftKey(projectA);
  const sibling = routerDraftKey(projectB);
  const saved = JSON.stringify({
    text: "unsent",
    attachments: [
      {
        kind: "asset",
        name: "draft.png",
        mimeType: "image/png",
        size: 3,
        assetId: crypto.randomUUID(),
      },
    ],
  });
  const entries = new Map([
    [key, saved],
    [sibling, saved],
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
      clearProjectDrafts(projectA);
      assert.deepEqual([...entries.keys()], [sibling]);
      assert.equal(draft.snapshot().draft.attachments.length, 0);
    },
  );
});
