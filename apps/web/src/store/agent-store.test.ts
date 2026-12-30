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
  const restore = new AbortController();
  assert.equal(await store.loadAround(4, restore.signal), true);
  assert.equal(await store.loadAround(3, restore.signal), false);
  restore.abort();
  assert.equal(await store.loadAround(4, restore.signal), false);
  assert.equal(reads, 1);
  assert.equal(store.retained, false);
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

test("sparse history pages in both directions, retains the reader and live tail, and stops on cancellation", async () => {
  const all = Array.from({ length: 2400 }, (_, i) => entry(1 + 3 * i));
  const controller = new AbortController();
  let abort = false;
  const store = new AgentStore(
    project,
    { kind: "router" },
    {
      async *streamAgent(_project, _owner, options) {
        yield {
          type: "snapshot",
          view: {
            conversation: { id: 1 },
            entries: all.slice(-60),
            before: all.at(-61)?.id,
            docs: {},
          },
        };
        await new Promise<void>((resolve) =>
          options?.signal?.addEventListener("abort", () => resolve()),
        );
      },
      async listAgentEntries(_project, _owner, options) {
        const page = all.filter(
          (e) => e.id >= (options?.minEntryId ?? 1) && e.id <= (options?.maxEntryId ?? Infinity),
        );
        if (options?.order === "descending") page.reverse();
        if (abort) controller.abort();
        const limit = options?.limit ?? 60;
        return {
          entries: page.slice(0, limit),
          ...(page.length > limit ? { nextCursor: "more" } : {}),
        };
      },
    },
  );
  const stop = store.subscribe(() => {});
  await tick();
  assert.ok(await store.loadAround(601, controller.signal));
  function gap() {
    const item = store.getSnapshot().items.find((i) => i.kind === "gap");
    assert.ok(item?.kind === "gap");
    return item;
  }
  const first = gap();
  await store.fillGap(first, true);
  assert.equal(gap().upTo, first.upTo - 180);
  assert.equal(gap().after, first.after);
  for (let i = 0; i < 12; i++) {
    const id = gap().after;
    store.setAnchor(id);
    await store.fillGap(gap(), false);
    const { entries } = store.getSnapshot();
    assert.ok(entries.length <= 300);
    assert.ok(entries.some((e) => e.id === id));
    assert.equal(entries.at(-1)?.id, all.at(-1)?.id);
    assert.equal(gap().after, id + 180);
  }
  const before = store.getSnapshot().entries;
  abort = true;
  assert.equal(await store.fillGap(gap(), true, controller.signal), undefined);
  assert.equal(store.getSnapshot().entries, before);
  assert.equal(store.getSnapshot().loadingOlder, false);
  stop();
});

test("an in-flight live patch cannot move the compact paging frontier back to the same tools", async () => {
  let send = () => {};
  const view = {
    conversation: { id: 1 },
    entries: Array.from({ length: 60 }, (_, i) => entry(2941 + i)),
    before: 2940,
    docs: {},
  };
  const store = new AgentStore(
    project,
    { kind: "router" },
    {
      async *streamAgent(_project, _owner, options) {
        yield { type: "snapshot", view };
        let attempt = 0;
        while (!options?.signal?.aborted) {
          await new Promise<void>((resolve) => {
            send = resolve;
          });
          yield {
            type: "patch",
            ops: [],
            retired: false,
            view: { ...view, docs: { "pi.live": { generation: { attempt: ++attempt } } } },
          };
        }
      },
      async listAgentEntries(_project, _owner, options) {
        const last = options?.maxEntryId;
        assert.ok(last);
        send();
        await tick();
        store.setAnchor(undefined);
        return {
          entries: Array.from({ length: 61 }, (_, i) => entry(last - i)),
          nextCursor: "older",
        };
      },
    },
  );
  const stop = store.subscribe(() => {});
  await tick();
  for (let i = 1; i <= 36; i++) {
    const first = store.getSnapshot().entries[0]?.id;
    assert.ok(first);
    store.setAnchor(first);
    await store.loadOlder(undefined, first);
    const snapshot = store.getSnapshot();
    assert.equal(snapshot.live?.generation?.attempt, i);
    assert.equal(snapshot.entries[0]?.id, first - 60);
    assert.equal(snapshot.entries.at(-1)?.id, 3000);
    assert.ok(snapshot.entries.length <= 300);
  }
  stop();
  send();
});

test("live-only updates do not compact the prefetched page away from a dense viewport", async () => {
  const next = Promise.withResolvers<void>();
  const tail = {
    conversation: { id: 1 },
    entries: Array.from({ length: 60 }, (_, i) => entry(401 + i)),
    before: 400,
    docs: {},
  };
  const store = new AgentStore(
    project,
    { kind: "router" },
    {
      async *streamAgent() {
        yield { type: "snapshot", view: tail };
        await next.promise;
        yield {
          type: "patch",
          ops: [],
          retired: false,
          view: { ...tail, docs: { "pi.live": { generation: { attempt: 2 } } } },
        };
        yield { type: "end", reason: "completed" };
      },
      async listAgentEntries(_project, _owner, options) {
        const end = options?.maxEntryId;
        assert.ok(end);
        return {
          entries: Array.from({ length: 61 }, (_, i) => entry(end - i)),
          nextCursor: "older",
        };
      },
    },
  );
  const stop = store.subscribe(() => {});
  await tick();
  for (let i = 0; i < 4; i++) await store.loadOlder();
  store.setAnchor(291, [291, 411, 460]);
  await store.loadOlder(undefined, 161);
  const first = store.getSnapshot().entries[0]?.id;
  assert.equal(first, 101);
  store.setAnchor(411, [411, 460]);
  next.resolve();
  await tick();
  assert.equal(store.getSnapshot().live?.generation?.attempt, 2);
  assert.equal(store.getSnapshot().entries[0]?.id, first);
  await store.loadOlder(undefined, first);
  assert.equal(store.getSnapshot().entries[0]?.id, 41);
  assert.equal(
    store.getSnapshot().items.some((item) => item.kind === "gap"),
    false,
  );
  stop();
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
