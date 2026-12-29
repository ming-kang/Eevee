import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import {
  BackgroundTaskId,
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  ProjectId,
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
        return { tasks: revision === 0 ? [task("running")] : [] };
      },
      async readTask(_p, _owner, taskId, options) {
        assert.equal(taskId, id);
        assert.equal(options?.bytes, 1);
        single++;
        if (single === 1) throw new Error("Transient outage");
        return { task: { ...task("completed"), endedAt: Date.now() }, output };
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
        revisions: { routerTasks: revision, tickets: {} },
        tickets: [],
        questions: [],
      }),
    }),
  );
  const a = store.subscribe(() => {});
  const b = store.subscribe(() => {});
  await Promise.all([store.refresh(), store.refresh()]);
  assert.equal(listeners.size, 1);
  for (const fn of listeners) fn();
  assert.deepEqual(limits, [100]);
  revision++;
  for (const fn of listeners) fn();
  await tick();
  assert.deepEqual(limits, [100, 100]);
  assert.equal(store.getSnapshot().activeTasks.length, 1);
  await store.refresh();
  assert.equal(store.getSnapshot().activeTasks.length, 0);
  assert.equal(store.getSnapshot().finishedTasks[0]?.status, "completed");
  await store.refresh();
  assert.equal(store.getSnapshot().finishedTasks.length, 1);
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
});
