import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  api,
  deleteProject,
  fetchQuery,
  invalidateQueryCache,
  readQueryCache,
  retireProject,
  subscribeToQuery,
  workspaceFetch,
} from "./api.ts";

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

test("deleting a project aborts in-flight workspace requests and prevents queued fetches", async (t) => {
  const deletion = Promise.withResolvers<Response>();
  const tree = Promise.withResolvers<Response>();
  const fetch = t.mock.method(globalThis, "fetch", (input: string, init: RequestInit) =>
    init?.method === "DELETE"
      ? deletion.promise
      : input.includes("other")
        ? Promise.resolve(new Response())
        : tree.promise,
  );
  const path = "/api/projects/delete-in-flight/files/tree";
  const request = workspaceFetch(path);
  const removing = deleteProject("delete-in-flight");
  tree.resolve(new Response(null, { status: 404 }));
  await assert.rejects(request, { name: "AbortError" });
  await assert.rejects(workspaceFetch(path), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 2);
  deletion.resolve(Response.json({ ok: true, id: "delete-in-flight" }));
  await removing;
  await assert.rejects(workspaceFetch(path), { name: "AbortError" });
  retireProject("remote-removal");
  await assert.rejects(workspaceFetch("/api/projects/remote-removal/files/tree"), {
    name: "AbortError",
  });
  assert.equal((await workspaceFetch("/api/projects/other/files/tree")).ok, true);
  assert.equal(fetch.mock.callCount(), 3);
});

test("manual compaction accepts both the current response and optional outcome fields", async (t) => {
  const payloads = [{ ok: true }, { ok: true, compacted: false, reason: "No context yet" }];
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", (input: string) => {
    paths.push(input);
    return Promise.resolve(Response.json(payloads.shift()));
  });
  const legacy = await api.compactRouter("x");
  assert.equal(legacy.ok, true);
  assert.equal(legacy.compacted, undefined);
  assert.equal(legacy.reason, undefined);
  assert.deepEqual(await api.compactTicket("x", "tk-12345678", 7, { instructions: "focus" }), {
    ok: true,
    compacted: false,
    reason: "No context yet",
  });
  assert.equal(paths[1], "/api/projects/x/tickets/tk-12345678/workers/7/compact");
});
