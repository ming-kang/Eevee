import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { type EntryRecordPayload, ProjectId } from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { AgentStore } from "./agent-store.ts";
import { followStream } from "./shared.ts";

const project = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
const entry = (id: number): EntryRecordPayload => ({ id, kind: "message", conversationId: 1 });

test("hidden views do not retain an agent; two active subscriptions share one resumable transcript", async () => {
  const starts: (number | undefined)[] = [];
  const signals: AbortSignal[] = [];
  let reads = 0;
  const store = new AgentStore(
    project,
    { kind: "router" },
    {
      async *streamAgent(_project, _owner, options) {
        const signal = options?.signal;
        assert.ok(signal);
        signals.push(signal);
        starts.push(options?.from);
        const id = starts.length === 1 ? 5 : 6;
        yield {
          type: "snapshot",
          view: { conversation: { id: 1 }, entries: [entry(id)], docs: {}, before: id - 1 },
        };
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      },
      async listAgentEntries(_project, _owner, options) {
        reads++;
        assert.equal(options?.order, "descending");
        assert.ok(options?.signal);
        return { entries: [entry(4), entry(2)] };
      },
    },
  );
  const hidden = store.subscription(false)(() => {});
  assert.equal(store.retained, false);
  const stop1 = store.subscribe(() => {});
  const stop2 = store.subscribe(() => {});
  await tick();
  assert.deepEqual(starts, [undefined]);
  assert.equal(store.getSnapshot().connection, "open");
  assert.equal(store.getSnapshot().hasOlder, true);
  await Promise.all([store.loadOlder(), store.loadOlder()]);
  assert.equal(reads, 1);
  assert.deepEqual(
    store.getSnapshot().entries.map((item) => item.id),
    [2, 4, 5],
  );
  stop1();
  stop1();
  assert.equal(signals[0]?.aborted, false);
  stop2();
  assert.equal(signals[0]?.aborted, true);
  assert.equal(store.getSnapshot().connection, "closed");
  const stop3 = store.subscribe(() => {});
  await tick();
  assert.deepEqual(starts, [undefined, 6]);
  assert.deepEqual(
    store.getSnapshot().entries.map((item) => item.id),
    [2, 4, 5, 6],
  );
  stop3();
  hidden();
});

test("a distant link loads a bounded window without replacing the live tail, and ignores stale requests", async () => {
  let calls = 0;
  const controller = new AbortController();
  const store = new AgentStore(
    project,
    { kind: "router" },
    {
      async *streamAgent(_project, _owner, options) {
        yield {
          type: "snapshot",
          view: {
            conversation: { id: 1 },
            entries: [entry(8000)],
            before: 7999,
            docs: { "pi.live": { generation: { attempt: 3 } } },
          },
        };
        await new Promise<void>((resolve) =>
          options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
      },
      async listAgentEntries(_project, _owner, options) {
        calls++;
        const descending = options?.order === "descending";
        const id = descending ? options?.maxEntryId : options?.minEntryId;
        assert.ok(id);
        assert.ok(options?.limit && options.limit <= 32);
        if (id === 4000) controller.abort();
        return {
          entries: Array.from({ length: options.limit }, (_, i) =>
            entry(id + (descending ? -i : i)),
          ),
        };
      },
    },
  );
  const release = store.subscribe(() => {});
  await tick();
  const fresh = new AbortController();
  assert.equal(await store.loadAround(1000, fresh.signal), true);
  const data = store.getSnapshot();
  assert.equal(data.live?.generation?.attempt, 3);
  assert.equal(data.entries[0]?.id, 970);
  assert.equal(data.entries.at(-1)?.id, 8000);
  assert.equal(data.items.at(-2)?.kind, "gap");
  assert.equal(data.hasOlder, true);
  assert.equal(data.entries.filter(({ id }) => id === 1000).length, 1);
  assert.equal(await store.loadAround(1001, fresh.signal), true);
  assert.equal(await store.loadAround(8100, fresh.signal), false);
  assert.equal(calls, 2);
  assert.equal(await store.loadAround(4000, controller.signal), false);
  assert.equal(store.getSnapshot().entries, data.entries);
  release();
});

test("a reset before the initial snapshot is visible and does not loop", async () => {
  const store = new AgentStore(
    project,
    { kind: "router" },
    {
      async *streamAgent() {
        yield { type: "reset", reason: "too_large" };
      },
      async listAgentEntries() {
        return { entries: [] };
      },
    },
  );
  const stop = store.subscribe(() => {});
  await tick();
  assert.equal(store.getSnapshot().connection, "error");
  assert.match(String(store.getSnapshot().error), /too_large/);
  stop();
});

test("410 is a permanent stream error, not a reconnect timer", { timeout: 500 }, async () => {
  const error = new EeveeApiError(410, { code: "http_error", message: "Gone", detail: "Expired" });
  let calls = 0;
  const failures: unknown[] = [];
  await followStream(
    new AbortController().signal,
    () => {
      calls++;
      throw error;
    },
    () => undefined,
    (err) => failures.push(err),
  );
  assert.equal(calls, 1);
  assert.deepEqual(failures, [error]);
});
