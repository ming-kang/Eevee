import assert from "node:assert/strict";
import { test } from "node:test";
import { type TicketWorker, WorkerId } from "@eevee/protocol";
import { canCloseWorker, workerFailureSettings } from "./worker-targets.ts";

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

test("only open Workers can be closed", () => {
  const openIdle = worker(11, "Idle", { activity: "idle" });
  const openRunning = worker(12, "Running", { activity: "running" });
  const closed = worker(13, "Closed", { closedAt: 50, activity: "closed" });
  assert.equal(canCloseWorker(openIdle), true);
  assert.equal(canCloseWorker(openRunning), true);
  assert.equal(canCloseWorker(closed), false);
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
