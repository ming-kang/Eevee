import assert from "node:assert/strict";
import { test } from "node:test";
import { stuckWorkers, type Ticket, TicketId, type TicketWorker, WorkerId } from "@eevee/protocol";
import {
  canContinueTicket,
  ticketProgressRows,
  ticketStopRequest,
  workerDisplayName,
  workerFailureSettings,
  workerHasReport,
  workerOutcome,
  workerStopRequest,
  workerThreads,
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
  assert.deepEqual(stuckWorkers({ ...ticket(workers, "failed"), closedThrough: 1 }), [failed]);
  assert.deepEqual(stuckWorkers(ticket(workers, "running")), []);
});

test("a failed Worker that another one continued no longer needs attention", () => {
  const failed = worker(11, "Deploy", "failed", 1);
  const other = worker(22, "Verify", "failed", 2);
  const resumed = { ...worker(33, "Deploy", "reported", 3), continues: failed.id };
  assert.deepEqual(stuckWorkers(ticket([failed, other, resumed], "failed")), [other]);
});

test("a Worker and the ones it continued read as one thread, newest first", () => {
  const a = worker(11, "A", "reported", 1);
  const b = worker(22, "B", "reported", 2);
  const b2 = { ...worker(33, "B", "failed", 3), continues: b.id };
  const b3 = { ...worker(44, "B", "running", 4), continues: b2.id };
  const branch = { ...worker(55, "B", "running", 5), continues: b.id };
  assert.deepEqual(workerThreads([a, b, b2, b3]), [
    { latest: b3, earlier: [b2, b], continues: undefined },
    { latest: a, earlier: [], continues: undefined },
  ]);
  assert.deepEqual(workerThreads([b, b2, b3, branch]), [
    { latest: branch, earlier: [b], continues: undefined },
    { latest: b3, earlier: [b2], continues: b },
  ]);
});

test("work that ended without a delivery can be continued, active work cannot", () => {
  for (const status of ["failed", "blocked", "stopped", "done"] as const)
    assert.equal(canContinueTicket(ticket([], status)), true, status);
  for (const status of ["draft", "running", "stopping", "review"] as const)
    assert.equal(canContinueTicket(ticket([], status)), false, status);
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
  const current = ticket([a, b, c], "review");
  for (const item of [a, b, c])
    assert.deepEqual(workerStopRequest(current, { id: item.id }), {
      status: "stopped",
      workerId: item.id,
    });
  assert.equal(workerStopRequest(current, { id: WorkerId.from(44) }), undefined);
});

test("saved, failed, stopped, and stopping runs cannot be stopped as a Worker", () => {
  for (const status of ["stopping", "reported", "failed", "stopped"] as const) {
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
  assert.equal(ticketStopRequest(ticket([], "review")), undefined);
  assert.deepEqual(ticketStopRequest({ ...current, status: "review" }), {
    status: "stopped",
    allWorkers: true,
    expectedRevision: 7,
  });
  assert.deepEqual(ticketStopRequest({ ...current, status: "review", activeTasks: 1 }), {
    status: "stopped",
    allWorkers: true,
    expectedRevision: 7,
  });
  assert.equal(ticketStopRequest({ ...current, status: "stopping", activeTasks: 1 }), undefined);
});
