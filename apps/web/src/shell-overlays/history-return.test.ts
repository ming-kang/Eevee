import assert from "node:assert/strict";
import test from "node:test";
import { adjacentHistoryOriginKey, captureHistoryOrigin } from "./history-return.ts";

const origin = { key: "k0", url: "http://127.0.0.1:4173/#/p/p-one/ticket/t-9" };
const search = { key: "k1", url: "http://127.0.0.1:4173/#/p/p-one/history" };
const item = (entry: { key: string; url: string | null }, sameDocument = true) => ({
  ...entry,
  sameDocument,
});

test("only a distinct pushed entry outside history is captured", () => {
  assert.equal(captureHistoryOrigin(true, origin, search), undefined);
  assert.equal(captureHistoryOrigin(false, undefined, search), undefined);
  assert.equal(captureHistoryOrigin(false, origin, { key: "k0", url: search.url }), undefined);
  assert.deepEqual(captureHistoryOrigin(false, origin, search), { origin, search });
});

test("exact origin entry and unchanged search entry allow only an adjacent same-document target", () => {
  const saved = captureHistoryOrigin(false, origin, search);
  assert.ok(saved);
  const current = { key: "k1", url: search.url };
  assert.equal(adjacentHistoryOriginKey(saved, [item(origin), item(current)], current), "k0");

  for (const entries of [
    [item(current)],
    [item(origin), item({ key: "k1.5", url: search.url }), item(current)],
    [item({ key: "k0", url: `${origin.url}?x=1` }), item(current)],
  ]) {
    assert.equal(adjacentHistoryOriginKey(saved, entries, current), undefined);
  }
  assert.equal(
    adjacentHistoryOriginKey(saved, [item(origin, false), item(current)], current),
    undefined,
  );
  for (const other of [
    { key: "k2", url: search.url },
    { key: "k1", url: `${search.url}?q=abc` },
    { key: "k1", url: null },
    undefined,
  ]) {
    assert.equal(adjacentHistoryOriginKey(saved, [item(origin), item(current)], other), undefined);
  }
});
