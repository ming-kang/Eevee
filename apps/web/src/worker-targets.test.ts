import assert from "node:assert/strict";
import { test } from "node:test";
import { type Ticket, TicketId, type TicketWorker, WorkerId } from "@eevee/protocol";
import {
  canCloseTicket,
  canCloseWorker,
  canContinueTicket,
  workerFailureSettings,
} from "./worker-targets.ts";

const worker = (
  conversationId: number,
  title: string,
  options: Partial<TicketWorker> = {},
): TicketWorker => ({
  id: WorkerId.from(conversationId),
  title,
  cwd: "/work",
  startedAt: conversationId,
  activity: "running",
  ...options,
});

const ticket = (workers: TicketWorker[], closedAt?: number): Ticket => ({
  id: TicketId.from(1),
  content: "# Ticket",
  workers,
  ...(closedAt === undefined ? {} : { closedAt }),
  activeTasks: 0,
  failedTasks: 0,
  createdAt: 1,
  updatedAt: 1,
});

test("workers and tickets close from open state and stay closed irreversibly", () => {
  const openIdle = worker(11, "Idle", { activity: "idle" });
  const openRunning = worker(12, "Running", { activity: "running" });
  const closed = worker(13, "Closed", { closedAt: 50, activity: "closed" });
  assert.equal(canCloseWorker(openIdle), true);
  assert.equal(canCloseWorker(openRunning), true);
  assert.equal(canCloseWorker(closed), false);

  assert.equal(canCloseTicket(ticket([closed])), true);
  assert.equal(canCloseTicket(ticket([openIdle, closed])), true);
  assert.equal(canCloseTicket(ticket([openIdle, openRunning])), true);
  assert.equal(canCloseTicket(ticket([closed], 60)), false);
});

test("open tickets can be continued and closed tickets cannot", () => {
  assert.equal(canContinueTicket(ticket([])), true);
  assert.equal(
    canContinueTicket(
      ticket([worker(11, "Failed", { activity: "idle", failure: { reason: "timeout" } })]),
    ),
    true,
  );
  assert.equal(canContinueTicket(ticket([], 20)), false);
});

test("failed Workers lead to each settings page that can fix them, once", () => {
  const model = (provider: string) => ({ provider, modelId: "m" });
  const auth = { reason: "provider_response", detail: "401 Invalid API key" };
  const a = { ...worker(11, "A", { activity: "idle" }), model: model("anthropic"), failure: auth };
  const b = { ...worker(22, "B", { activity: "idle" }), model: model("anthropic"), failure: auth };
  const c = { ...worker(33, "C", { activity: "idle" }), model: model("openai"), failure: auth };
  const d = { ...worker(44, "D"), failure: { reason: "no_model" } };
  const timeout = { ...worker(55, "E"), failure: { reason: "timeout" } };
  const idle = worker(66, "F", { activity: "idle" });
  assert.deepEqual(workerFailureSettings([a, b, c, d, timeout, idle]), [
    { section: "providers", provider: "anthropic" },
    { section: "providers", provider: "openai" },
    { section: "models", provider: undefined },
  ]);
});
