import assert from "node:assert/strict";
import test from "node:test";
import { EeveeApiError } from "@eevee/protocol/client";
import { type DirectoryPages, DirectoryRequests } from "./tree-pages.ts";

const folder = "ws-1/dist";
const first = { paths: ["dist/a.txt"], nextCursor: "page2", truncated: false };
const second = { paths: ["dist/b.txt"], truncated: true };
function browser() {
  let snapshot: DirectoryPages = new Map();
  const requests = new DirectoryRequests((pages) => {
    snapshot = pages;
  });
  return { requests, page: (id = folder) => snapshot.get(id) };
}

test("Directory pages are manual, append once and retry the failed cursor", async () => {
  const { requests, page } = browser();
  await requests.load(folder, async (cursor) => {
    assert.equal(cursor, undefined);
    return first;
  });
  assert.deepEqual(page(), first);
  await requests.load(folder, async () => {
    throw new Error("offline");
  });
  assert.deepEqual(page(), { ...first, state: "retry" });
  await requests.load(folder, async (cursor) => {
    assert.equal(cursor, "page2");
    return second;
  });
  assert.deepEqual(page(), { paths: [...first.paths, ...second.paths], truncated: true });
});

test("Scope invalidation aborts even nested requests and late replies cannot replace fresh results", async () => {
  const { requests, page } = browser();
  const held = Promise.withResolvers<typeof first>();
  let aborted = false;
  const pending = requests.load(`${folder}/sub`, async (_, signal) => {
    signal.addEventListener("abort", () => {
      aborted = true;
    });
    return held.promise;
  });
  const other = "ws-1/distinct";
  await requests.load(other, async () => first);
  requests.clear(folder);
  assert.ok(aborted);
  assert.deepEqual(page(other), first);
  await requests.load(`${folder}/sub`, async () => second);
  held.resolve(first);
  await pending;
  assert.deepEqual(page(`${folder}/sub`), second);
  requests.clear();
  assert.equal(page(other), undefined);
});

test("Background refresh preserves completed pages and cancels an uncommitted next page", async () => {
  const { requests, page } = browser();
  await requests.load(folder, async () => first);
  const held = Promise.withResolvers<typeof second>();
  const pending = requests.load(folder, () => held.promise);
  assert.equal(page()?.state, "loading");
  requests.cancelPending();
  held.resolve(second);
  await pending;
  assert.deepEqual(page(), first);
});

test("A revision conflict discards stale descendants and waits for manual restart on page one", async () => {
  const { requests, page } = browser();
  await requests.load(folder, async () => first);
  await requests.load(`${folder}/sub`, async () => first);
  await requests.load(folder, async () => {
    throw new EeveeApiError(409, { code: "revision_conflict", message: "Directory changed" });
  });
  assert.equal(page(`${folder}/sub`), undefined);
  assert.deepEqual(page(), { paths: [], truncated: false, state: "refresh" });
  await requests.load(folder, async (cursor) => {
    assert.equal(cursor, undefined);
    return second;
  });
  assert.deepEqual(page(), second);
});
