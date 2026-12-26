import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  type EntryId,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type TaskId,
} from "@earendil-works/pi-durable";
import { summarizeTicket, type TicketWorkerActivity } from "@eevee/protocol";
import { AgentScheduleDoc } from "../src/docs.ts";
import { workerSummaryInTx } from "../src/router-tickets.ts";
import { requireTicketInTx } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { readRouterSummary, workerActivitiesInTx } from "../src/views.ts";
import {
  fauxResponses,
  isProjectQuiet,
  openTestProject,
  startTicket,
  waitFor,
} from "./project-fixture.ts";
import { isWorkerCall } from "./task-fixture.ts";

const context = BACKGROUND_CONTEXT;

test("Worker activity agrees in the Ticket, Router tools, and project stream across admission, failure and close", async (t) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses(async (ctx) => {
      if (!isWorkerCall(ctx)) return reply("Noted.");
      entered.resolve();
      await release.promise;
      return reply("", { stopReason: "error", errorMessage: "Worker model unavailable" });
    }),
  });
  t.after(async () => {
    release.resolve();
    await f.close();
  });
  const { project, config } = f;
  const { id, workerId } = await startTicket(project, { title: "Parity", prompt: "Inspect." });
  let latest = await project.snapshot();
  t.after(
    project.subscribe((state) => {
      latest = state;
    }),
  );
  const check = async (expected: TicketWorkerActivity) => {
    const ticket = await project.tickets.get(id);
    assert.equal(ticket.workers[0]?.activity, expected);
    await project.harness.commit(async (tx) => {
      const stored = await requireTicketInTx(tx, id);
      const worker = stored.workers[0];
      assert.ok(worker);
      assert.equal((await workerActivitiesInTx(tx, stored)).get(workerId), expected);
      const summary = await workerSummaryInTx(tx, worker);
      assert.equal(summary.activity, expected);
      assert.match(summary.text, new RegExp(`\\[${expected}\\]`));
    }, context);
    assert.deepEqual(
      latest.tickets.find((row) => row.id === id),
      summarizeTicket(ticket),
    );
  };
  await check("queued");
  config.update((current) => ({ ...current, limits: { ...current.limits, maxActiveWorkers: 1 } }));
  await entered.promise;
  await check("running");
  release.resolve();
  await waitFor(() => isProjectQuiet(project), "Worker failure delivered");
  await check("idle");
  const ticket = await project.tickets.get(id);
  assert.equal(ticket.workers[0]?.failure?.reason, "model_error");
  await project.harness.commit(async (tx) => {
    const schedule = await tx.doc(AgentScheduleDoc);
    schedule.deliveryFrom[workerConversationId(workerId)] = 1 as EntryId;
    const stored = await requireTicketInTx(tx, id);
    assert.equal(
      (await workerActivitiesInTx(tx, stored)).get(workerId),
      "idle",
      "an unreported result is not queued input",
    );
    delete schedule.deliveryFrom[workerConversationId(workerId)];
  }, context);
  await project.tickets.closeWorker(id, workerId);
  await check("closed");
});

test("incremental Router model and failure updates match a fresh read in either document order", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { project } = f;
  const { harness } = project;
  let latest = await project.snapshot();
  t.after(
    project.subscribe((state) => {
      latest = state;
    }),
  );
  for (const first of [true, false]) {
    await harness.commit(async (tx) => {
      const setModel = async () => {
        const agent = await tx.doc(AgentDoc, ROOT_CONVERSATION_ID);
        agent.thinkingLevel = first ? "high" : "low";
      };
      if (first) await setModel();
      const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
      live.runFailure = {
        taskId: 123 as TaskId,
        inputs: [],
        reason: "model_error",
        detail: first ? "first" : "second",
      };
      if (!first) await setModel();
    }, context);
    assert.equal(latest.router.activity, "failed");
    assert.equal(latest.router.model?.thinkingLevel, first ? "high" : "low");
    assert.deepEqual(latest.router, await readRouterSummary(harness, context));
  }
  for (const reason of ["aborted", "reset"] as const) {
    await harness.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
      live.runFailure = { taskId: 124 as TaskId, inputs: [], reason };
    }, context);
    assert.equal(latest.router.activity, "idle");
    assert.deepEqual(latest.router, await readRouterSummary(harness, context));
  }
});
