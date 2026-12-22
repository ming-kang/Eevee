import assert from "node:assert/strict";
import { test } from "node:test";
import { type Ticket, TicketId, type TicketWorker, WorkerId } from "@eevee/protocol";
import {
  canContinueTicket,
  ticketAttentionWorkers,
  ticketProgressRows,
  ticketStopRequest,
  workerDisplayName,
  workerFailureSettings,
  workerHasReport,
  workerOutcome,
  workerStopRequest,
} from "./worker-targets.ts";

const worker = (
  conversationId: number,
  title: string,
  status: TicketWorker["status"] = "running",
  n = conversationId,
) => ({
  dispatchNo: n,
  id: WorkerId.from(conversationId),
  title,
  status,
  cwd: "/work",
  startedAt: conversationId,
  updatedAt: conversationId,
});

const ticket = (workers: TicketWorker[], status: Ticket["status"]): Ticket => ({
  id: TicketId.from(1),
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

test("a failed Ticket surfaces the failed Workers of its current round, not earlier ones", () => {
  const before = worker(11, "Before reopening", "failed", 1);
  const failed = worker(22, "Deploy", "failed", 2);
  const stopped = worker(33, "Verify", "stopped", 3);
  const workers = [before, failed, stopped];
  assert.deepEqual(ticketAttentionWorkers({ ...ticket(workers, "failed"), closedThrough: 1 }), [
    failed,
  ]);
  assert.deepEqual(ticketAttentionWorkers(ticket(workers, "running")), []);
});

test("work that ended without a delivery can be continued, active work cannot", () => {
  for (const status of ["failed", "blocked", "stopped", "done"] as const)
    assert.equal(canContinueTicket(ticket([], status)), true, status);
  for (const status of ["draft", "running", "stopping", "review"] as const)
    assert.equal(canContinueTicket(ticket([], status)), false, status);
});

test("Reports are offered only for Workers that have delivered one", () => {
  assert.equal(workerHasReport(worker(11, "Deploy", "failed")), false);
  assert.equal(workerHasReport(worker(11, "Deploy", "review")), true);
  assert.equal(workerHasReport(worker(11, "Deploy", "blocked")), true);
  assert.equal(workerHasReport({ ...worker(11, "Deploy", "stopped"), reportSpecVersion: 1 }), true);
});

test("Workers of an accepted round no longer wait for review", () => {
  const accepted = worker(11, "Deploy", "review", 1);
  const next = worker(22, "Verify", "review", 2);
  const closed = { closedThrough: 1 };
  assert.deepEqual(workerOutcome(closed, accepted), { status: "done", label: "Done" });
  assert.equal(workerOutcome(closed, next).label, "Router review");
  assert.equal(workerOutcome({}, accepted).label, "Router review");
  assert.equal(workerOutcome(closed, worker(11, "Deploy", "failed", 1)).label, "Failed");
});

test("failed Workers lead to each settings page that can fix them, once", () => {
  const model = (provider: string) => ({ provider, modelId: "m" });
  const auth = { reason: "provider_response", detail: "401 Invalid API key" };
  const a = { ...worker(11, "A", "failed"), model: model("anthropic"), failure: auth };
  const b = { ...worker(22, "B", "failed"), model: model("anthropic"), failure: auth };
  const c = { ...worker(33, "C", "failed"), model: model("openai"), failure: auth };
  const d = { ...worker(44, "D", "failed"), failure: { reason: "no_model" } };
  const timeout = { ...worker(55, "E", "failed"), failure: { reason: "timeout" } };
  const blocked = worker(66, "F", "blocked");
  assert.deepEqual(workerFailureSettings([a, b, c, d, timeout, blocked]), [
    { section: "providers", provider: "anthropic" },
    { section: "providers", provider: "openai" },
    { section: "models", provider: undefined },
  ]);
  assert.deepEqual(workerFailureSettings([timeout, blocked]), []);
});

test("individual Worker stops target only the reviewed running run", () => {
  const a = worker(11, "Input stability", "review", 1);
  const b = worker(22, "Narrow screens", "running", 2);
  const c = worker(33, "Protocol checks", "running", 3);
  const current = ticket([a, b, c], "running");
  assert.deepEqual(workerStopRequest(current, { id: WorkerId.from(22) }), {
    status: "stopped",
    workerId: WorkerId.from(22),
  });
  assert.deepEqual(workerStopRequest(current, c), {
    status: "stopped",
    workerId: WorkerId.from(33),
  });
  assert.equal(workerStopRequest(current, { id: WorkerId.from(11) }), undefined);
  assert.equal(workerStopRequest(current, { id: WorkerId.from(44) }), undefined);
});

test("finished, stopping, and replacement runs cannot be stopped as a Worker", () => {
  for (const status of ["stopping", "review", "blocked", "failed", "stopped"] as const) {
    const current = ticket([worker(11, "Finished", status, 4)], "running");
    assert.equal(workerStopRequest(current, { id: WorkerId.from(11) }), undefined);
  }
  const replacement = ticket([worker(55, "Replacement", "running", 5)], "running");
  assert.equal(workerStopRequest(replacement, { id: WorkerId.from(11) }), undefined);
  assert.deepEqual(workerStopRequest(replacement, { id: WorkerId.from(55) }), {
    status: "stopped",
    workerId: WorkerId.from(55),
  });
  const stoppingTicket = ticket([worker(11, "A", "running", 1)], "stopping");
  assert.equal(workerStopRequest(stoppingTicket, { id: WorkerId.from(11) }), undefined);
});

test("overall details list only active Workers with their own progress or status", () => {
  const a = { ...worker(11, "Input", "review", 1), progress: "A progress" };
  const b = { ...worker(22, "Narrow screens", "running", 2), progress: "B progress" };
  const c = worker(33, "Stopping", "stopping", 3);
  const current = ticket([a, b, c], "running");
  const progress = [
    { dispatchNo: 2, workerId: WorkerId.from(22), title: b.title, progress: "B progress" },
    { dispatchNo: 3, workerId: WorkerId.from(33), title: c.title },
  ];
  const rows = ticketProgressRows(current, progress);
  assert.deepEqual(
    rows.map((row) => [row.workerId, row.status, row.progress]),
    [
      ["w-22", "running", "B progress"],
      ["w-33", "stopping", undefined],
    ],
  );
  assert.equal(workerDisplayName(b), "w-22 · Narrow screens");
  assert.deepEqual(ticketProgressRows(current, undefined), []);
  const updated = [
    { dispatchNo: 4, workerId: WorkerId.from(44), title: c.title, progress: "Fresh" },
  ];
  assert.deepEqual(ticketProgressRows(current, updated), [{ ...updated[0], status: "running" }]);
});

test("whole Ticket stops carry the displayed revision and never reuse a Worker target", () => {
  const current = ticket([worker(11, "A", "running", 1)], "running");
  assert.deepEqual(ticketStopRequest(current), {
    status: "stopped",
    allWorkers: true,
    expectedRevision: 7,
  });
  assert.equal(ticketStopRequest({ ...current, status: "review" }), undefined);
  assert.deepEqual(ticketStopRequest({ ...current, status: "review", activeTasks: 1 }), {
    status: "stopped",
    allWorkers: true,
    expectedRevision: 7,
  });
  assert.equal(ticketStopRequest({ ...current, status: "stopping", activeTasks: 1 }), undefined);
});
