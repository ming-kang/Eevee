import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  getCurrentSystemPrompt,
  fauxAssistantMessage as reply,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { LiveDoc, ROOT_CONVERSATION_ID, type TaskId } from "@earendil-works/pi-durable";
import { TASK_NOTIFICATION_ENTRY_KIND } from "@eevee/protocol";
import { AgentInputQueueDoc, WorkerRunDoc } from "../src/docs.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { workerActivityFromState } from "../src/views.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  startTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";

const CTX = BACKGROUND_CONTEXT;

test("a queued Root task notice does not restart an idle Root with an unrecovered runFailure", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => reply("Unexpected automatic Root retry."), 20),
  });
  t.after(() => f.close());
  const p = f.project;
  await p.router.send("Initial user message");
  await p.root.waitForIdle(CTX);
  await p.settled();
  const callsBefore = f.faux.state.callCount;

  await p.harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
    live.runFailure = {
      taskId: 999_991 as TaskId,
      inputs: [],
      reason: "model_error",
      detail: "provider quota exhausted",
    };
    const queue = await tx.doc(AgentInputQueueDoc);
    queue.items.push({
      kind: "input",
      conversationId: ROOT_CONVERSATION_ID,
      requestId: "test:root-task-while-failed",
      content: "ROOT-BACKGROUND-TASK-RESULT-AFTER-FAIL",
      entry: {
        kind: TASK_NOTIFICATION_ENTRY_KIND,
        data: { taskId: "task-999", command: "npm test", status: "completed" },
      },
    });
  }, CTX);

  await waitFor(async () => {
    const queue = await p.harness.snapshot(AgentInputQueueDoc, CTX);
    return !queue?.items.some((item) => item.requestId === "test:root-task-while-failed");
  }, "Root queued task item drained");
  await new Promise((r) => setTimeout(r, 200));
  await p.root.waitForIdle(CTX);

  assert.equal(
    f.faux.state.callCount,
    callsBefore,
    "task notice must not restart failed Root model",
  );
  const context = await p.root.context(CTX);
  assert.ok(
    context.messages.some((m) => messageText(m).includes("ROOT-BACKGROUND-TASK-RESULT-AFTER-FAIL")),
    "task result still recorded in Root context",
  );
});

test("workerActivityFromState only reports waiting when ask_router is actually parked", () => {
  const runningLive = {
    run: { taskId: 1, inputs: [], turns: 2 },
    tools: [{ callId: "other", name: "bash", status: "running", taskId: 50 }],
  } as never;
  const question = { question: { taskId: 77 as TaskId, text: "stale question" } };
  assert.equal(
    workerActivityFromState({ closedAt: undefined }, runningLive, question, false),
    "running",
  );

  const parkedLive = {
    run: { taskId: 1, inputs: [], turns: 1 },
    tools: [{ callId: "ask", name: "ask_router", status: "sleeping", taskId: 77 }],
  } as never;
  assert.equal(
    workerActivityFromState({ closedAt: undefined }, parkedLive, question, false),
    "waiting",
  );
});

test("a stale question on an actively running Worker neither shows waiting nor bypasses maxActiveWorkers", async (t) => {
  let inFlight = 0;
  let maxInFlight = 0;
  const hold = Promise.withResolvers<void>();
  const enteredHold = Promise.withResolvers<void>();
  const isWorkerCall = (ctx: TranscriptContext) =>
    getCurrentSystemPrompt(ctx.messages).includes("<worker-role>");
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    responses: fauxResponses(async (ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        const last = lastNonSystem(ctx);
        const text = last ? messageText(last) : "";
        if (text.endsWith("Hold A run")) {
          enteredHold.resolve();
          await hold.promise;
          return reply("A completed after hold.");
        }
        return reply("B completed.");
      } finally {
        inFlight--;
      }
    }, 30),
  });
  t.after(async () => {
    hold.resolve();
    await f.close();
  });
  const p = f.project;
  const a = await startTicket(p, { title: "A", prompt: "Hold A run" });
  await enteredHold.promise;
  const convA = workerConversationId(a.workerId);

  await p.harness.commit(async (tx) => {
    (await tx.doc(WorkerRunDoc, convA)).question = {
      taskId: 999_992 as TaskId,
      text: "leftover question from aborted tool",
    };
  }, CTX);

  const ticket = await p.tickets.get(a.id);
  await routerSendTicket(p, ticket.id, { kind: "start", title: "B" }, "Run B now");
  await new Promise((r) => setTimeout(r, 300));

  assert.equal(
    maxInFlight,
    1,
    `stale question must not let a second Worker model run (peak ${maxInFlight})`,
  );
  assert.equal((await workerOf(p, a.id, a.workerId)).activity, "running");
  assert.equal(
    (await p.harness.snapshot(WorkerRunDoc, convA, CTX))?.question,
    undefined,
    "scheduler reconciles stale question doc away",
  );

  hold.resolve();
  await waitFor(() => isProjectQuiet(p), "both Workers finish after release", 15_000);
});

test("scheduler wakes when only LiveDoc tool slot transitions to sleeping after a question pass", async (t) => {
  const hold = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const isWorkerCall = (ctx: TranscriptContext) =>
    getCurrentSystemPrompt(ctx.messages).includes("<worker-role>");
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    responses: fauxResponses(async (ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Hold A model")) {
        entered.resolve();
        await hold.promise;
        return reply("A model finished.");
      }
      if (text.endsWith("Run B model")) return reply("B model finished.");
      return reply("Fallback worker reply.");
    }, 30),
  });
  t.after(async () => {
    hold.resolve();
    await f.close();
  });
  const p = f.project;
  const a = await startTicket(p, { title: "A", prompt: "Hold A model" });
  await entered.promise;
  const convA = workerConversationId(a.workerId);

  let syntheticToolTaskId: TaskId | undefined;
  await p.harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, convA);
    const runTaskId = live.run?.taskId;
    assert.ok(runTaskId !== undefined);
    syntheticToolTaskId = runTaskId;
    live.tools = [
      {
        callId: "ask-sim",
        name: "ask_router",
        status: "running",
        taskId: runTaskId,
      },
    ];
    (await tx.doc(WorkerRunDoc, convA)).question = {
      taskId: runTaskId,
      text: "simulated pending question before park",
    };
  }, CTX);

  await routerSendTicket(p, a.id, { kind: "start", title: "B" }, "Run B model");
  await new Promise((r) => setTimeout(r, 200));
  const bModelRanEarly = async () =>
    (await p.tickets.get(a.id)).workers.find((w) => w.title === "B")?.reply !== undefined;
  assert.equal(await bModelRanEarly(), false, "B stays queued while slot is still running");

  await p.harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, convA);
    const slot = live.tools?.[0];
    assert.ok(slot !== undefined && syntheticToolTaskId !== undefined);
    slot.status = "sleeping";
  }, CTX);

  const bTicketWorker = () =>
    p.tickets.get(a.id).then((t) => t.workers.find((w) => w.title === "B"));
  await waitFor(
    async () => (await bTicketWorker())?.reply !== undefined,
    "B starts and replies after LiveDoc-only sleeping slot transition",
    1500,
  );
  hold.resolve();
  await waitFor(
    async () => (await p.tickets.result(a.id, a.workerId)).text === "A model finished.",
    "A finishes",
  );
});
