import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay, setImmediate as tick } from "node:timers/promises";
import {
  BackgroundTaskId,
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  ProjectId,
  TicketId,
  WorkerId,
} from "@eevee/protocol";
import { createEeveeClient } from "@eevee/protocol/client";
import { mergeTaskRecords, partitionTasks, TaskLogHub, TasksStore } from "./tasks-store.ts";

const projectId = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
const owner = { kind: "router" } as const;
const id = BackgroundTaskId.from(4);
const task = (status: BackgroundTaskStatus, n = 4): BackgroundTaskRecord => ({
  id: BackgroundTaskId.from(n),
  startedAt: 2,
  command: "test",
  status,
});
const output = { text: "hi", fromByte: 0, endByte: 2, totalBytes: 2, truncated: false };

test("all task states are monotone, including the first terminal outcome and output clock", () => {
  const stopping = task("stopping");
  assert.equal(mergeTaskRecords(stopping, task("running")), stopping);
  assert.equal(mergeTaskRecords(stopping, task("queued")), stopping);
  assert.equal(mergeTaskRecords(task("running"), task("queued")).status, "running");
  for (const status of ["failed", "timed_out", "cancelled", "completed", "interrupted"] as const) {
    const done = task(status);
    assert.equal(mergeTaskRecords(stopping, done).status, status);
    assert.equal(mergeTaskRecords(done, task("running")), done);
    assert.equal(mergeTaskRecords(done, task(status === "failed" ? "completed" : "failed")), done);
  }
  const current = { ...stopping, lastOutputAt: 10 };
  assert.equal(mergeTaskRecords(current, { ...stopping, lastOutputAt: 9 }), current);
  assert.equal(mergeTaskRecords(current, { ...stopping, lastOutputAt: 12 }).lastOutputAt, 12);
});

test("task partitions deduplicate by ID and sort the terminal window by actual end time", () => {
  const { tasks, activeTasks, finishedTasks } = partitionTasks(
    [task("failed")],
    [
      { ...task("completed", 1), endedAt: 15 },
      task("running"),
      task("running", 3),
      task("stopping", 3),
      { ...task("completed", 5), endedAt: 9 },
      task("running", 3),
    ],
  );
  assert.equal(tasks.length, 4);
  assert.deepEqual(
    activeTasks.map((t) => t.status),
    ["stopping"],
  );
  assert.deepEqual(
    finishedTasks.map((t) => t.id),
    [BackgroundTaskId.from(1), BackgroundTaskId.from(5), id],
  );
});

test("two readers share a bounded revision-driven list, missed active tasks are confirmed separately", async () => {
  let revision = 0;
  const limits: (number | undefined)[] = [];
  const listeners = new Set<() => void>();
  let single = 0;
  const store = new TasksStore(
    projectId,
    owner,
    {
      async listTasks(_p, _owner, options) {
        limits.push(options?.limit);
        return { tasks: revision === 0 ? [task("running", 2), task("running")] : [] };
      },
      async listProjectTasks() {
        throw new Error("not project scope");
      },
      async lookupTask(_p, _owner, taskId) {
        single++;
        if (taskId !== id) throw new Error("Transient outage");
        return { task: { ...task("completed"), owner, endedAt: Date.now() } };
      },
    },
    () => ({
      subscribe(fn) {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
      getSnapshot: () => ({
        connection: "open",
        reconnects: 0,
        seq: 4,
        revisions: { routerTasks: revision, projectTasks: revision, taskOwners: 0, tickets: {} },
        tickets: [],
        questions: [],
      }),
    }),
  );
  const a = store.subscribeList(() => {});
  const b = store.subscribeList(() => {});
  await Promise.all([store.refresh(), store.refresh()]);
  assert.equal(listeners.size, 1);
  for (const fn of listeners) fn();
  assert.deepEqual(limits, [100]);
  revision++;
  for (const fn of listeners) fn();
  await tick();
  assert.deepEqual(limits, [100, 100]);
  assert.equal(single, 2);
  assert.equal(store.getSnapshot().activeTasks.length, 0);
  assert.equal(store.getSnapshot().finishedTasks[0]?.status, "completed");
  await store.refresh();
  assert.equal(store.getSnapshot().finishedTasks.length, 0);
  a();
  b();
  assert.equal(listeners.size, 0);
});

test("the protocol client opens one WebSocket per shared log and replays its tail even after a release", async (t) => {
  const sockets: Socket[] = [];
  class Socket {
    closed = false;
    url: string;
    onmessage?: (event: { data: string }) => void;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
    close() {
      this.closed = true;
    }
    frame(event: string, data: unknown) {
      this.onmessage?.({ data: JSON.stringify({ event, data }) });
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  assert.ok(original);
  Object.defineProperty(globalThis, "WebSocket", { value: Socket, configurable: true });
  t.after(() => {
    Object.defineProperty(globalThis, "WebSocket", original);
  });
  const hub = new TaskLogHub(createEeveeClient({ baseUrl: "" }));
  const first = hub.get(projectId, owner, id);
  const a = first.subscribe(() => {});
  const socket = sockets[0];
  assert.ok(socket);
  assert.equal(
    socket.url,
    `/api/projects/${projectId}/router/tasks/task-4/stream?mode=tail&bytes=49152`,
  );
  socket.frame("snapshot", { task: task("running"), output });
  await tick();
  const second = hub.get(projectId, { kind: "router" }, id);
  const b = second.subscribe(() => {});
  assert.equal(second.getSnapshot().text, "hi");
  assert.equal(sockets.length, 1);
  socket.frame("chunk", { text: "!", fromByte: 2, endByte: 3, totalBytes: 3 });
  socket.frame("chunk", { text: "!", fromByte: 2, endByte: 3, totalBytes: 3 });
  socket.frame("status", { task: task("stopping") });
  socket.frame("status", { task: task("running") });
  await tick();
  assert.equal(first.getSnapshot().text, "hi!");
  assert.equal(second.getSnapshot().task?.status, "stopping");
  a();
  await tick();
  assert.equal(socket.closed, false);
  b();
  await tick();
  assert.equal(socket.closed, false);
  const transferred = second.subscribe(() => {});
  await delay(110);
  assert.equal(sockets.length, 1);
  transferred();
  await delay(110);
  assert.equal(socket.closed, true);
  const again = hub.get(projectId, owner, id);
  const stop = again.subscribe(() => {});
  assert.equal(again.getSnapshot().text, "hi!");
  assert.equal(sockets.length, 2);
  sockets[1]?.frame("snapshot", { task: task("completed"), output });
  sockets[1]?.frame("end", { reason: "terminal" });
  await tick();
  assert.equal(again.getSnapshot().done, true);
  assert.equal(sockets[1]?.closed, true);
  stop();
  await delay(110);
  const reopen = again.subscribe(() => {});
  assert.equal(again.getSnapshot().done, true);
  assert.equal(sockets.length, 2);
  reopen();
});

test("failed task stream retries immediately inside the transfer grace period", async () => {
  let attempts = 0;
  const hub = new TaskLogHub({
    async *streamTask() {
      attempts++;
      if (attempts === 1) yield { type: "end", reason: "failed", message: "unavailable" };
      else {
        yield { type: "snapshot", task: task("completed"), output };
        yield { type: "end", reason: "terminal" };
      }
    },
  });
  const log = hub.get(projectId, owner, id);
  const stop = log.subscribe(() => {});
  await tick();
  assert.equal(log.getSnapshot().connection, "error");
  assert.equal(log.getSnapshot().done, false);
  log.reconnect();
  await tick();
  assert.equal(attempts, 2);
  assert.equal(log.getSnapshot().done, true);
  assert.equal(log.getSnapshot().error, undefined);
  stop();
});

test("the header upgrades in flight, keeps a bounded history on downgrade and invalidates retired owners", async () => {
  const worker = {
    kind: "worker",
    ticketId: TicketId.from(3),
    workerId: WorkerId.from(6),
  } as const;
  let revision = 0;
  let taskOwners = 0;
  let changed = () => {};
  const statuses: (string | undefined)[] = [];
  const pending: ((tasks: (BackgroundTaskRecord & { owner: typeof worker })[]) => void)[] = [];
  const store = new TasksStore(
    projectId,
    undefined,
    {
      async listTasks() {
        throw new Error("no agent reads");
      },
      async lookupTask() {
        throw new Error("no fan out");
      },
      listProjectTasks(_p, options) {
        statuses.push(options?.status);
        return new Promise((resolve) => pending.push((tasks) => resolve({ tasks })));
      },
    },
    () => ({
      subscribe(fn) {
        changed = fn;
        return () => {};
      },
      getSnapshot: () => ({
        connection: "open",
        reconnects: 0,
        seq: revision,
        revisions: { taskOwners, projectTasks: revision, routerTasks: 0, tickets: {} },
        tickets: [],
        questions: [],
      }),
    }),
  );
  const header = store.subscribe(() => {});
  const popup = store.subscribeList(() => {});
  const center = store.subscribeList(() => {});
  assert.deepEqual(statuses, ["active"]);
  const running = { ...task("running"), owner: worker };
  pending[0]?.([running]);
  await tick();
  assert.deepEqual(statuses, ["active", undefined]);
  assert.equal(store.getSnapshot().loaded, false);
  const done = { ...running, status: "completed" as const, endedAt: 1 };
  store.update(done);
  pending[1]?.([running]);
  await tick();
  assert.equal(store.getSnapshot().loaded, true);
  assert.equal(store.getSnapshot().activeTasks.length, 0);
  popup();
  center();
  revision++;
  changed();
  pending[2]?.([]);
  await tick();
  assert.deepEqual(statuses, ["active", undefined, "active"]);
  assert.deepEqual(store.getSnapshot().finishedTasks, [done]);
  const reopen = store.subscribeList(() => {});
  for (let i = 5; i <= 110; i++)
    store.update({ ...done, id: BackgroundTaskId.from(i), endedAt: i });
  assert.equal(store.getSnapshot().finishedTasks.length, 100);
  const before = store.getSnapshot().ownerRevision;
  revision++;
  taskOwners++;
  changed();
  assert.notEqual(store.getSnapshot().ownerRevision, before);
  assert.deepEqual(store.getSnapshot().tasks, []);
  pending[3]?.([done]);
  await tick();
  assert.deepEqual(store.getSnapshot().tasks, []);
  pending[4]?.([]);
  await tick();
  assert.equal(store.getSnapshot().loaded, true);
  assert.deepEqual(store.getSnapshot().tasks, []);
  assert.deepEqual(statuses, ["active", undefined, "active", undefined, undefined]);
  reopen();
  header();
});

test("a late running snapshot cannot keep an old task active after it falls outside the finished window", async () => {
  const old = { ...task("running"), owner };
  const recent = Array.from({ length: 100 }, (_, i) => ({
    ...task("completed", i + 10),
    owner,
    endedAt: i + 10,
  }));
  let revision = 0;
  let changed = () => {};
  let lookups = 0;
  const store = new TasksStore(
    projectId,
    undefined,
    {
      async listTasks() {
        throw new Error("unexpected agent read");
      },
      async listProjectTasks() {
        return { tasks: revision === 0 ? [old, ...recent] : recent };
      },
      async lookupTask() {
        lookups++;
        throw new Error("unexpected automatic lookup");
      },
    },
    () => ({
      subscribe(fn) {
        changed = fn;
        return () => {};
      },
      getSnapshot: () => ({
        connection: "open",
        reconnects: 0,
        seq: revision,
        revisions: { taskOwners: 0, projectTasks: revision, routerTasks: revision, tickets: {} },
        tickets: [],
        questions: [],
      }),
    }),
  );
  const stop = store.subscribeList(() => {});
  await tick();
  assert.deepEqual(store.getSnapshot().activeTasks, [old]);
  revision++;
  changed();
  store.update(old);
  await tick();
  assert.equal(store.getSnapshot().tasks.length, 100);
  assert.equal(store.getSnapshot().activeTasks.length, 0);
  assert.equal(
    store.getSnapshot().tasks.some((row) => row.id === id),
    false,
  );
  assert.equal(lookups, 0);
  stop();
});

test("project task refresh ignores worker chatter, coalesces revisions, and rejects stale releases", async () => {
  const worker = {
    kind: "worker",
    ticketId: TicketId.from(3),
    workerId: WorkerId.from(6),
  } as const;
  let revision = 0;
  let seq = 1;
  let reconnects = 0;
  let notify = () => {};
  const pending: { signal?: AbortSignal; resolve: (status: BackgroundTaskStatus) => void }[] = [];
  const store = new TasksStore(
    projectId,
    undefined,
    {
      async listTasks() {
        throw new Error("no agent reads");
      },
      async lookupTask() {
        throw new Error("unexpected lookup");
      },
      listProjectTasks(_projectId, options) {
        return new Promise((resolve) =>
          pending.push({
            signal: options?.signal,
            resolve: (status) => resolve({ tasks: [{ ...task(status), owner: worker }] }),
          }),
        );
      },
    },
    () => ({
      subscribe(fn) {
        notify = fn;
        return () => {};
      },
      getSnapshot: () => ({
        connection: "open",
        reconnects,
        seq,
        revisions: {
          routerTasks: 0,
          projectTasks: revision,
          taskOwners: 0,
          tickets: { [worker.ticketId]: seq },
        },
        tickets: [],
        questions: [],
      }),
    }),
  );
  const stop = store.subscribeList(() => {});
  pending[0]?.resolve("running");
  await tick();
  for (seq = 2; seq < 500; seq++) notify();
  assert.equal(pending.length, 1);
  revision++;
  notify();
  revision++;
  notify();
  pending[1]?.resolve("running");
  await tick();
  assert.equal(pending.length, 3);
  store.update({ ...task("completed"), owner: worker });
  pending[2]?.resolve("running");
  await tick();
  assert.equal(store.getSnapshot().activeTasks.length, 0);
  reconnects++;
  notify();
  stop();
  assert.equal(pending[3]?.signal?.aborted, true);
  const release = store.subscribeList(() => {});
  pending[4]?.resolve("completed");
  await tick();
  const latest = store.getSnapshot();
  pending[3]?.resolve("queued");
  await tick();
  assert.equal(store.getSnapshot(), latest);
  assert.deepEqual(latest.finishedTasks[0]?.owner, worker);
  release();
});
