import assert from "node:assert/strict";
import { test } from "node:test";
import { EeveeConnectionError } from "@eevee/protocol/client";
import { keepStreaming } from "./api.ts";
import { connectedFetch, isOffline, onReconnect, whenReachable } from "./connection.ts";
import type { Problem } from "./error-messages.ts";

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a stopped Engine is noticed once, and live updates resume when it returns", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let running = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (!running) throw new TypeError("Failed to fetch");
    return Response.json({ ok: true, url });
  });
  let recoveries = 0;
  t.after(onReconnect(() => recoveries++));
  const reports: (Problem | undefined)[] = [];
  let connections = 0;
  let received = 0;
  const stop = keepStreaming(
    async ({ signal, alive }) => {
      connections++;
      await connectedFetch("/stream", { signal });
      alive();
      received++;
      return await new Promise<"done">((resolve) =>
        signal.addEventListener("abort", () => resolve("done")),
      );
    },
    (problem) => reports.push(problem),
  );
  t.after(stop);
  await settle();
  await settle();
  assert.equal(isOffline(), true);
  assert.equal(received, 0);
  assert.deepEqual(reports, []);

  const before = connections;
  running = true;
  t.mock.timers.tick(2000);
  await settle();
  await settle();
  assert.equal(isOffline(), false);
  assert.equal(recoveries, 1);
  assert.equal(connections, before + 1);
  assert.equal(received, 1);
});

test("a proxy answering for a stopped Engine counts as unreachable, a JSON error does not", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const mock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ code: "internal_error", message: "x" }, { status: 500 }),
  );
  assert.equal((await connectedFetch("/api/x")).status, 500);
  mock.mock.mockImplementation(async (url) =>
    String(url).endsWith("/health")
      ? Response.json({ ok: true })
      : new Response("Bad gateway", { status: 502, headers: { "content-type": "text/plain" } }),
  );
  await assert.rejects(connectedFetch("/api/x"), EeveeConnectionError);
  await settle();
  assert.equal(isOffline(), false);
  t.mock.timers.tick(2000);
});

test("a part of the app that could not load while the Engine was down loads once it is back", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let running = false;
  t.mock.method(globalThis, "fetch", async () => {
    if (!running) throw new TypeError("Failed to fetch");
    return Response.json({ ok: true });
  });
  const load = async () => {
    if (!running) throw new TypeError("Failed to fetch dynamically imported module");
    return "settings";
  };
  const part = whenReachable(load);
  await settle();
  await settle();
  running = true;
  t.mock.timers.tick(2000);
  assert.equal(await part, "settings");

  const missing = new TypeError("gone");
  await assert.rejects(
    whenReachable(() => Promise.reject(missing)),
    missing,
  );
});
