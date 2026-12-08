import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fetchQuery, invalidateQueryCache, readQueryCache, subscribeToQuery } from "./api.ts";

test("prefix invalidation notifies subscribers and fences both in-flight results and deduplication", async () => {
  const key = "settings:project";
  const first = Promise.withResolvers<string>();
  let calls = 0;
  const load = () => (++calls === 1 ? first.promise : Promise.resolve("fresh"));
  let notifications = 0;
  const unsubscribe = subscribeToQuery(key, () => notifications++);
  const unrelated = subscribeToQuery("unrelated", () => assert.fail("unexpected notification"));
  const stale = fetchQuery(load, 0, key);
  const deduplicated = fetchQuery(load, 0, key);
  assert.equal(deduplicated.promise, stale.promise);
  deduplicated.release();
  await Promise.resolve();
  invalidateQueryCache("settings:");
  assert.equal(notifications, 1);
  assert.equal(stale.isCurrent(), false);
  const fresh = fetchQuery(load, 0, key);
  assert.notEqual(fresh.promise, stale.promise);
  assert.equal(await fresh.promise, "fresh");
  first.resolve("old");
  await stale.promise;
  assert.equal(readQueryCache(key)?.data, "fresh");
  fresh.release();
  stale.release();
  unsubscribe();
  unrelated();
  invalidateQueryCache(key);
});

test("an invalidated, unmounted query cannot repopulate an empty cache", async () => {
  const key = "workspace:unmounted";
  const pending = Promise.withResolvers<string>();
  const request = fetchQuery(() => pending.promise, 0, key);
  await Promise.resolve();
  invalidateQueryCache(key);
  request.release();
  pending.resolve("old");
  await request.promise;
  assert.equal(readQueryCache(key), undefined);
});

test("query cleanup does not produce an unhandled rejection on failure or abort", async () => {
  const failed = fetchQuery(() => Promise.reject(new Error("failed")), 0, "failure");
  await assert.rejects(failed.promise, /failed/);
  failed.release();
  const aborted = fetchQuery(
    (signal) =>
      new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      ),
    0,
    "abort",
  );
  await Promise.resolve();
  aborted.release();
  await assert.rejects(aborted.promise, { name: "AbortError" });
  await setImmediate();
});
