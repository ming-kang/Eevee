import assert from "node:assert/strict";
import { test } from "node:test";
import { failedWorkers, type Ticket, TicketId, type TicketWorker, WorkerId } from "@eevee/protocol";
import {
  canContinueTicket,
  ticketStopRequest,
  workerFailureSettings,
  workerStopRequest,
} from "./worker-targets.ts";

const worker = (
  conversationId: number,
  title: string,
  status: TicketWorker["status"] = "running",
): TicketWorker => ({
  round: 1,
  id: WorkerId.from(conversationId),
  title,
  status,
  cwd: "/work",
  startedAt: conversationId,
});

const ticket = (workers: TicketWorker[], status: Ticket["status"] = "open"): Ticket => ({
  id: TicketId.from(1),
  title: "Ticket",
  body: "",
  todos: [],
  workers,
  status,
  specVersion: 1,
  round: 1,
  acceptances: [],
  activeTasks: 0,
  failedTasks: 0,
  revision: 7,
  createdAt: 1,
  updatedAt: 1,
});

test("a Ticket surfaces failed Workers until another takes over or it is reopened", () => {
  const before = worker(11, "Before reopening", "failed");
  const failed = { ...worker(22, "Deploy", "failed"), round: 2, endedAt: 30 };
  const stopped = { ...worker(33, "Verify", "stopped"), round: 2 };
  const peer = { ...stopped, startedAt: 21 };
  assert.deepEqual(failedWorkers({ ...ticket([before, failed, peer]), round: 2 }), [failed]);
  assert.deepEqual(failedWorkers({ ...ticket([before, failed, stopped]), round: 2 }), []);
});

test("work that ended without a delivery can be continued, active work cannot", () => {
  for (const status of ["blocked", "stopped", "done"] as const)
    assert.equal(canContinueTicket(ticket([], status)), true, status);
  assert.equal(canContinueTicket(ticket([])), false);
  assert.equal(canContinueTicket(ticket([worker(11, "Deploy", "failed")])), true);
  for (const status of ["queued", "waiting", "running", "stopping", "replied", "reported"] as const)
    assert.equal(canContinueTicket(ticket([worker(11, "Deploy", status)])), false, status);
});

test("failed Workers lead to each settings page that can fix them, once", () => {
  const model = (provider: string) => ({ provider, modelId: "m" });
  const auth = { reason: "provider_response", detail: "401 Invalid API key" };
  const a = { ...worker(11, "A", "failed"), model: model("anthropic"), failure: auth };
  const b = { ...worker(22, "B", "failed"), model: model("anthropic"), failure: auth };
  const c = { ...worker(33, "C", "failed"), model: model("openai"), failure: auth };
  const d = { ...worker(44, "D", "failed"), failure: { reason: "no_model" } };
  const timeout = { ...worker(55, "E", "failed"), failure: { reason: "timeout" } };
  const replied = worker(66, "F", "replied");
  assert.deepEqual(workerFailureSettings([a, b, c, d, timeout, replied]), [
    { section: "providers", provider: "anthropic" },
    { section: "providers", provider: "openai" },
    { section: "models", provider: undefined },
  ]);
  assert.deepEqual(workerFailureSettings([timeout, replied]), []);
});

test("individual Worker stops target running Workers and Workers waiting for feedback", () => {
  const a = worker(11, "Input stability", "replied");
  const b = worker(22, "Narrow screens", "running");
  const c = worker(33, "Protocol checks", "queued");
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
    const current = ticket([worker(11, "Finished", status)]);
    assert.equal(workerStopRequest(current, { id: WorkerId.from(11) }), undefined);
  }
  const replacement = ticket([worker(55, "Replacement", "running")]);
  assert.equal(workerStopRequest(replacement, { id: WorkerId.from(11) }), undefined);
  assert.deepEqual(workerStopRequest(replacement, { id: WorkerId.from(55) }), {
    status: "stopped",
    workerId: WorkerId.from(55),
  });
  const stopped = ticket([worker(11, "A", "running")], "stopped");
  assert.equal(workerStopRequest(stopped, { id: WorkerId.from(11) }), undefined);
});

test("whole Ticket stops carry the displayed revision and never reuse a Worker target", () => {
  const current = ticket([worker(11, "A", "running")]);
  assert.deepEqual(ticketStopRequest(current), {
    status: "stopped",
    allWorkers: true,
    expectedRevision: 7,
  });
  assert.equal(ticketStopRequest(ticket([])), undefined);
  assert.equal(ticketStopRequest(ticket([worker(11, "A", "reported")])), undefined);
  for (const open of [
    ticket([worker(11, "A", "replied")]),
    { ...ticket([]), activeTasks: 1 },
    ticket([worker(11, "A", "waiting")]),
  ])
    assert.deepEqual(ticketStopRequest(open), {
      status: "stopped",
      allWorkers: true,
      expectedRevision: 7,
    });
  assert.equal(ticketStopRequest({ ...current, status: "stopped", activeTasks: 1 }), undefined);
});
