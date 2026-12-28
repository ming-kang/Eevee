import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { AgentScheduleDoc, WorkerRunDoc } from "../src/docs.ts";
import { ProjectError } from "../src/errors.ts";
import { idleTicketWorkers } from "../src/ticket-closure.ts";
import { requireTicketInTx } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("close blockers are structured codes, and running Workers do not double-report undelivered", async (t) => {
  const gate = Promise.withResolvers<void>();
  let entered = false;
  const f = await openTestProject({
    responses: fauxResponses(async (context, options) => {
      const last = lastNonSystem(context);
      const text = last ? messageText(last) : "";
      if (text?.includes("hold")) {
        entered = true;
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted) {
            resolve();
            return;
          }
          options?.signal?.addEventListener("abort", () => resolve(), { once: true });
          void gate.promise.then(resolve);
        });
        return reply("", { stopReason: "aborted" });
      }
      return reply("done");
    }, 20),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const first = await startTicket(p, {
    title: "Blocked",
    workerTitle: "Runner A",
    prompt: "hold",
  });
  await waitFor(() => entered, "first Worker running");

  const b = await routerSendTicket(
    p,
    first.id,
    { kind: "start", profile: "Balanced", title: "Idle B" },
    "quick",
  );
  await waitFor(async () => {
    const ticket = await p.tickets.get(first.id);
    const workerB = ticket.workers.find((worker) => worker.id === b.workerId);
    return workerB?.reply !== undefined && workerB.activity === "idle";
  }, "second Worker replied and idle");

  const convA = workerConversationId(first.workerId);
  const convB = workerConversationId(b.workerId);

  const caught = await p.harness
    .commit(async (tx) => {
      const schedule = await tx.doc(AgentScheduleDoc);
      const entryA = await tx.latestEntryId(convA);
      const entryB = await tx.latestEntryId(convB);
      assert.ok(entryA !== undefined && entryB !== undefined);

      schedule.deliveryFrom[convA] = entryA;
      schedule.items.push({
        kind: "message",
        conversationId: convA,
        requestId: "queued-a",
        content: "more for A",
      });
      const stateA = await tx.doc(WorkerRunDoc, convA);
      stateA.stopping = true;

      schedule.deliveryFrom[convB] = entryB;
      schedule.items.push({
        kind: "message",
        conversationId: convB,
        requestId: "queued-b",
        content: "more for B",
      });

      const record = await requireTicketInTx(tx, first.id);
      await idleTicketWorkers(tx, record);
      return undefined;
    }, BACKGROUND_CONTEXT)
    .then(
      () => undefined,
      (error: unknown) => error,
    );

  assert.ok(caught instanceof ProjectError);
  const problem = caught.toApiError();
  assert.equal(problem.code, "ticket_busy");
  const blockers = problem.blockers ?? [];
  const a = blockers.find((item) => item.workerId === first.workerId);
  const bBlocker = blockers.find((item) => item.workerId === b.workerId);
  assert.ok(a && bBlocker);
  assert.equal(a.title, "Runner A");
  assert.deepEqual(a.reasons, ["running", "cleaning_up", "queued_work"]);
  assert.deepEqual(bBlocker.reasons, ["queued_work", "undelivered_result"]);
  assert.ok(!a.reasons.includes("undelivered_result"));
  assert.match(
    caught.message,
    new RegExp(`${first.workerId} \\(running, cleaning up, queued work\\)`),
  );
  assert.doesNotMatch(caught.message, /queued_work|background_tasks/);
});
