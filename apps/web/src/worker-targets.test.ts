import assert from "node:assert/strict";
import { test } from "node:test";
import { failedWorkers, type Ticket, TicketId, type TicketWorker, WorkerId } from "@eevee/protocol";
import {
  canContinueTicket,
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

const ticket = (workers: TicketWorker[], status: Ticket["status"] = "open"): Ticket => ({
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

test("a Ticket surfaces failed Workers until another takes over or it is reopened", () => {
  const before = worker(11, "Before reopening", "failed", 1);
  const failed = worker(22, "Deploy", "failed", 2);
  const stopped = worker(33, "Verify", "stopped", 3);
  const peer = { ...stopped, startedAt: 21 };
  assert.deepEqual(failedWorkers({ ...ticket([before, failed, peer]), closedThrough: 1 }), [
    failed,
  ]);
  assert.deepEqual(failedWorkers(ticket([before, failed, stopped])), []);
});

test("work that ended without a delivery can be continued, active work cannot", () => {
  for (const status of ["blocked", "stopped", "done"] as const)
    assert.equal(canContinueTicket(ticket([], status)), true, status);
  assert.equal(canContinueTicket(ticket([])), false);
  assert.equal(canContinueTicket(ticket([worker(11, "Deploy", "failed")])), true);
  for (const status of ["running", "stopping", "review", "blocked", "reported"] as const)
    assert.equal(canContinueTicket(ticket([worker(11, "Deploy", status)])), false, status);
});

test("only Workers with a saved final report have one; raw replies are not reports", () => {
  assert.equal(workerHasReport(worker(11, "Deploy", "failed")), false);
  assert.equal(workerHasReport(worker(11, "Deploy", "review")), false);
  assert.equal(workerHasReport(worker(11, "Deploy", "blocked")), false);
  const stoppedReply = { ...worker(11, "Deploy", "stopped"), replySpecVersion: 1 };
  assert.equal(workerHasReport(stoppedReply), false);
  assert.equal(workerHasReport(worker(11, "Deploy", "reported")), true);
});

test("Worker outcomes stay open for feedback until saved and never close from closedThrough", () => {
  const waiting = worker(11, "Deploy", "review", 1);
  const closed = { closedThrough: 2 };
  assert.deepEqual(workerOutcome(closed, waiting), {
    status: "review",
    label: "Waiting for feedback",
  });
  assert.equal(
    workerOutcome(closed, worker(22, "Blocked", "blocked", 2)).label,
    "Waiting for feedback",
  );
  assert.deepEqual(workerOutcome({}, worker(11, "Deploy", "reported", 1)), {
    status: "reported",
    label: "Report saved",
  });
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

test("individual Worker stops target running Workers and Workers waiting for feedback", () => {
  const a = worker(11, "Input stability", "review", 1);
  const b = worker(22, "Narrow screens", "running", 2);
  const c = worker(33, "Protocol checks", "blocked", 3);
  const current = ticket([a, b, c]);
  for (const item of [a, b, c])
    assert.deepEqual(workerStopRequest(current, { id: item.id }), {
      status: "stopped",
      workerId: item.id,
    });
  assert.equal(workerStopRequest(current, { id: WorkerId.from(44) }), undefined);
});

test("saved, failed, stopped, and stopping runs cannot be stopped as a Worker", () => {
  for (const status of ["stopping", "reported", "failed", "stopped"] as const) {
    const current = ticket([worker(11, "Finished", status, 4)]);
    assert.equal(workerStopRequest(current, { id: WorkerId.from(11) }), undefined);
  }
  const replacement = ticket([worker(55, "Replacement", "running", 5)]);
  assert.equal(workerStopRequest(replacement, { id: WorkerId.from(11) }), undefined);
  assert.deepEqual(workerStopRequest(replacement, { id: WorkerId.from(55) }), {
    status: "stopped",
    workerId: WorkerId.from(55),
  });
  const stopped = ticket([worker(11, "A", "running", 1)], "stopped");
  assert.equal(workerStopRequest(stopped, { id: WorkerId.from(11) }), undefined);
});

test("overall details list only active Workers with their own progress or status", () => {
  const a = { ...worker(11, "Input", "review", 1), progress: "A progress" };
  const b = { ...worker(22, "Narrow screens", "running", 2), progress: "B progress" };
  const c = worker(33, "Stopping", "stopping", 3);
  const current = ticket([a, b, c]);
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
  assert.deepEqual(ticketProgressRows({ ...current, status: "stopped" }, updated), [
    { ...updated[0], status: "stopping" },
  ]);
});

test("whole Ticket stops carry the displayed revision and never reuse a Worker target", () => {
  const current = ticket([worker(11, "A", "running", 1)]);
  assert.deepEqual(ticketStopRequest(current), {
    status: "stopped",
    allWorkers: true,
    expectedRevision: 7,
  });
  assert.equal(ticketStopRequest(ticket([])), undefined);
  assert.equal(ticketStopRequest(ticket([worker(11, "A", "reported", 1)])), undefined);
  for (const open of [
    ticket([worker(11, "A", "review", 1)]),
    { ...ticket([]), activeTasks: 1 },
    ticket([worker(11, "A", "blocked", 1)], "blocked"),
  ])
    assert.deepEqual(ticketStopRequest(open), {
      status: "stopped",
      allWorkers: true,
      expectedRevision: 7,
    });
  assert.equal(ticketStopRequest({ ...current, status: "stopped", activeTasks: 1 }), undefined);
});
