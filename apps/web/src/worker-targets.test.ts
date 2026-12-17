import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ticket, TicketWorker } from "@eevee/protocol";
import {
  ticketProgressRows,
  ticketStopRequest,
  workerDisplayName,
  workerStopRequest,
} from "./worker-targets.ts";

const worker = (
  conversationId: number,
  title: string,
  status: TicketWorker["status"] = "running",
  n = conversationId,
) =>
  ({
    n,
    conversationId,
    title,
    status,
    cwd: "/work",
    startedAt: conversationId,
    updatedAt: conversationId,
  }) as TicketWorker;

const ticket = (workers: TicketWorker[], status: Ticket["status"]): Ticket => ({
  id: "tk-00000001",
  title: "Ticket",
  body: "",
  todos: [],
  workers,
  status,
  specVersion: 1,
  activeTasks: 0,
  failedTasks: 0,
  revision: 7,
  createdAt: 1,
  updatedAt: 1,
});

test("individual Worker stops target only the reviewed running run", () => {
  const a = worker(11, "Input stability", "review", 1);
  const b = worker(22, "Narrow screens", "running", 2);
  const c = worker(33, "Protocol checks", "running", 3);
  const current = ticket([a, b, c], "running");
  assert.deepEqual(workerStopRequest(current, { conversationId: 22, n: 2 }), {
    status: "stopped",
    conversationId: 22,
    run: 2,
  });
  assert.deepEqual(workerStopRequest(current, c), {
    status: "stopped",
    conversationId: 33,
    run: 3,
  });
  assert.equal(workerStopRequest(current, { conversationId: 11, n: 1 }), undefined);
  assert.equal(workerStopRequest(current, { conversationId: 44, n: 4 }), undefined);
});

test("finished, stopping, and replacement runs cannot be stopped as a Worker", () => {
  for (const status of ["stopping", "review", "blocked", "failed", "stopped"] as const) {
    const current = ticket([worker(11, "Finished", status, 4)], "running");
    assert.equal(workerStopRequest(current, { conversationId: 11, n: 4 }), undefined);
  }
  const stale = ticket([worker(11, "First", "review", 1)], "running");
  assert.equal(workerStopRequest(stale, { conversationId: 11, n: 1 }), undefined);
  const replacement = ticket([worker(11, "Replacement", "running", 5)], "running");
  assert.equal(workerStopRequest(replacement, { conversationId: 11, n: 1 }), undefined);
  assert.deepEqual(workerStopRequest(replacement, { conversationId: 11, n: 5 }), {
    status: "stopped",
    conversationId: 11,
    run: 5,
  });
  const stoppingTicket = ticket([worker(11, "A", "running", 1)], "stopping");
  assert.equal(workerStopRequest(stoppingTicket, { conversationId: 11, n: 1 }), undefined);
});

test("overall details list only active Workers with their own progress or status", () => {
  const a = { ...worker(11, "Input", "review", 1), progress: "A progress" };
  const b = { ...worker(22, "Narrow screens", "running", 2), progress: "B progress" };
  const c = worker(33, "Stopping", "stopping", 3);
  const current = ticket([a, b, c], "running");
  const progress = [
    { run: 2, conversationId: 22, title: b.title, progress: "B progress" },
    { run: 3, conversationId: 33, title: c.title },
  ];
  const rows = ticketProgressRows(current, progress);
  assert.deepEqual(
    rows.map((row) => [row.conversationId, row.status, row.progress]),
    [
      [22, "running", "B progress"],
      [33, "stopping", undefined],
    ],
  );
  assert.equal(workerDisplayName(b), "Worker-22 · Narrow screens");
  assert.deepEqual(ticketProgressRows(current, undefined), []);
  const updated = [{ run: 4, conversationId: 33, title: c.title, progress: "Fresh" }];
  assert.deepEqual(ticketProgressRows(current, updated), [{ ...updated[0], status: "running" }]);
});

test("whole Ticket stops carry the displayed revision and never reuse a Worker target", () => {
  const current = ticket([worker(11, "A", "running", 1)], "running");
  assert.deepEqual(ticketStopRequest(current), {
    status: "stopped",
    allWorkers: true,
    expectedRevision: 7,
  });
  assert.equal(ticketStopRequest({ ...current, revision: 8 })?.expectedRevision, 8);
  assert.equal(ticketStopRequest({ ...current, status: "review" }), undefined);
  assert.deepEqual(ticketStopRequest({ ...current, status: "review", activeTasks: 1 }), {
    status: "stopped",
    allWorkers: true,
    expectedRevision: 7,
  });
  assert.equal(ticketStopRequest({ ...current, status: "stopping", activeTasks: 1 }), undefined);
});
