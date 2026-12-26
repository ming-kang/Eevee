import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  getCurrentSystemPrompt,
  fauxAssistantMessage as reply,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { LiveDoc, ROOT_CONVERSATION_ID, type TaskId } from "@earendil-works/pi-durable";
import { getConversationTask } from "@eevee/agent";
import { BackgroundTaskId, TASK_NOTIFICATION_ENTRY_KIND } from "@eevee/protocol";
import { ROUTER_MESSAGE_PREFIX } from "../src/agent-input.ts";
import { agentRunFactsOf, pendingQuestionOf } from "../src/agent-state.ts";
import { RouterMessageEntry, WorkerRunDoc } from "../src/docs.ts";
import { deliverTaskCompletionInTx } from "../src/task-events.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { workerActivity } from "../src/views.ts";
import {
  conversationEntries,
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

test("stopping a turn does not stop the Router from handling a later async result", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("Task handled."), 10) });
  t.after(() => f.close());
  const p = f.project;
  await p.harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
    live.runFailure = { taskId: 42 as TaskId, inputs: [], reason: "aborted" };
    await deliverTaskCompletionInTx(tx, p.root, {
      conversationId: ROOT_CONVERSATION_ID,
      requestId: "test:task-after-stop",
      content: "Task finished after stop",
      data: { taskId: BackgroundTaskId.from(123), command: "npm test", status: "completed" },
    });
  }, CTX);
  await waitFor(() => isProjectQuiet(p), "Router idle after task result");
  assert.equal(f.faux.state.callCount, 1);
  assert.equal(
    (await p.harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, CTX))?.runFailure,
    undefined,
  );
});

test("a background task result stays in context without waking a failed Router until explicit retry", async (t) => {
  let sawTaskResultOnRetry = false;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const messages = ctx.messages.map(messageText).join("\n");
      sawTaskResultOnRetry ||=
        messages.includes("ROOT-BACKGROUND-TASK-RESULT-AFTER-FAIL") &&
        messages.includes("DEFERRED-SHUTDOWN");
      return reply("Router handled it.");
    }, 20),
  });
  t.after(() => f.close());
  const p = f.project;
  await p.router.send("Initial user message");
  await waitFor(() => isProjectQuiet(p), "initial Router reply");
  await p.harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
    live.runFailure = {
      taskId: 999_991 as TaskId,
      inputs: [],
      reason: "model_error",
      detail: "synthetic router failure",
    };
  }, CTX);
  const callsBefore = f.faux.state.callCount;

  await p.harness.commit(async (tx) => {
    await deliverTaskCompletionInTx(tx, p.root, {
      conversationId: ROOT_CONVERSATION_ID,
      requestId: "test:root-task-while-failed",
      content: "ROOT-BACKGROUND-TASK-RESULT-AFTER-FAIL",
      data: { taskId: BackgroundTaskId.from(999), command: "npm test", status: "completed" },
    });
  }, CTX);

  await p.harness.commit(
    (tx) =>
      deliverTaskCompletionInTx(tx, p.root, {
        conversationId: ROOT_CONVERSATION_ID,
        requestId: "test:deferred-after-shutdown",
        content: "DEFERRED-SHUTDOWN",
        data: {
          taskId: BackgroundTaskId.from(1000),
          command: "npm run watch",
          status: "cancelled",
          cancelReason: "shutdown",
        },
      }),
    CTX,
  );
  await waitFor(
    async () =>
      (await conversationEntries(p.root)).filter(
        (entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND,
      ).length === 2,
    "both direct and deferred results retained",
  );
  await p.settled();
  assert.equal(f.faux.state.callCount, callsBefore, "failed Router not auto-woken by task result");
  const failedLive = await p.harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, CTX);
  assert.equal(failedLive?.run, undefined);
  assert.equal(failedLive?.runFailure?.detail, "synthetic router failure");
  const entries = await conversationEntries(p.root);
  const notice = entries.find((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND);
  assert.ok(notice, "task result keeps its notification entry");
  assert.ok(
    (notice.model ?? []).some(
      (message) =>
        message.role === "user" &&
        messageText(message).includes("ROOT-BACKGROUND-TASK-RESULT-AFTER-FAIL"),
    ),
    "task result retained as model-visible context",
  );

  sawTaskResultOnRetry = false;
  await p.router.retry();
  await waitFor(() => isProjectQuiet(p), "Router retry finished");
  assert.equal(sawTaskResultOnRetry, true, "explicit retry sees retained task result");
  assert.equal(
    (await p.harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, CTX))?.runFailure,
    undefined,
  );
});

test("a harness that closes without aborting tasks reports them interrupted on reopen", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("start-service"))
        return reply(
          [
            call("bash", {
              command: `${JSON.stringify(process.execPath.replaceAll("\\", "/"))} -e 'console.log("service-ready"); setInterval(()=>{},1000)'`,
              async: true,
            }),
          ],
          { stopReason: "toolUse" },
        );
      return reply("Noted.");
    }),
  });
  t.after(() => f.close());
  const a = await startTicket(f.project, { title: "Service", prompt: "start-service" });
  const conversationId = workerConversationId(a.workerId);
  const owner = { kind: "worker" as const, ticketId: a.id, workerId: a.workerId };
  await waitFor(async () => {
    const [task] = await f.project.backgroundTasks.list(owner, { status: "active" });
    if (task?.status !== "running" || !(await isProjectQuiet(f.project))) return false;
    const { output } = await f.project.backgroundTasks.read(owner, task.id);
    return output.text.includes("service-ready");
  }, "service emitted its startup marker and Worker is idle");
  const [held] = await f.project.backgroundTasks.list(owner, { status: "active" });
  assert.ok(held);
  const storage = f.storage;
  const close = storage.close;
  storage.close = async () => {};
  try {
    await f.project.harness.close(BACKGROUND_CONTEXT);
  } finally {
    storage.close = close;
  }
  const reopened = await f.open(storage, f.models);
  try {
    await waitFor(async () => {
      const record = await getConversationTask(reopened.harness, conversationId, held.id, CTX);
      return record?.status === "interrupted";
    }, "task reported as interrupted");
    await waitFor(() => isProjectQuiet(reopened), "Worker handled the interruption");
    const { items } = await reopened.agents.entries(
      { kind: "worker", ticketId: a.id, workerId: a.workerId },
      { order: "ascending" },
      100,
    );
    assert.equal(items.filter((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND).length, 1);
  } finally {
    await reopened.close();
  }
});

test("a second message to a Worker waiting on ask_router still reads as a Router message", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      if (!getCurrentSystemPrompt(ctx.messages).includes("<worker-role>")) return reply("Noted.");
      const last = lastNonSystem(ctx);
      if (last && messageText(last).endsWith("Ask first."))
        return reply([call("ask_router", { question: "Which database?" })], {
          stopReason: "toolUse",
        });
      return reply("Worker done.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "Ask", prompt: "Ask first." });
  await waitFor(
    async () => (await workerOf(p, a.id, a.workerId)).activity === "waiting",
    "Worker waiting on the Router",
  );
  const target = { kind: "send" as const, workerId: a.workerId };
  await Promise.all([
    routerSendTicket(p, a.id, target, "Use Postgres."),
    routerSendTicket(p, a.id, target, "Also add an index."),
  ]);
  await waitFor(() => isProjectQuiet(p), "Worker finished with both messages");
  const { items } = await p.agents.entries(
    { kind: "worker", ticketId: a.id, workerId: a.workerId },
    { order: "ascending" },
    100,
  );
  const texts = (entry: (typeof items)[number]) => (entry.model ?? []).map(messageText).join("\n");
  const answer = items.find((entry) => texts(entry).includes("Use Postgres."));
  assert.equal(answer?.model?.[0]?.role, "toolResult");
  const second = items.find((entry) => texts(entry).includes("Also add an index."));
  assert.ok(second);
  assert.equal(second.kind, RouterMessageEntry.kind);
  assert.equal(texts(second), `${ROUTER_MESSAGE_PREFIX}Also add an index.`);
});

test("Worker activity only reports waiting when ask_router is actually parked", () => {
  const runningLive = {
    run: { taskId: 1, inputs: [], turns: 2 },
    tools: [{ callId: "other", name: "bash", status: "running", taskId: 50 }],
  } as never;
  assert.equal(
    workerActivity({ closedAt: undefined }, agentRunFactsOf(runningLive), false),
    "running",
  );

  const parkedLive = {
    run: { taskId: 1, inputs: [], turns: 1 },
    tools: [
      {
        callId: "ask",
        name: "ask_router",
        status: "sleeping",
        taskId: 77,
        details: { question: "Which database?" },
      },
    ],
  } as never;
  assert.equal(
    workerActivity({ closedAt: undefined }, agentRunFactsOf(parkedLive), false),
    "waiting",
  );
  assert.deepEqual(pendingQuestionOf(parkedLive), { taskId: 77, text: "Which database?" });
});

test("a running Worker with non-question sleeping slots neither shows waiting nor bypasses maxActiveWorkers", async (t) => {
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
    const live = await tx.doc(LiveDoc, convA);
    live.tools = [
      { callId: "shell-sim", name: "bash", status: "sleeping", taskId: 999_992 as TaskId },
    ];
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
    "question" in ((await p.harness.snapshot(WorkerRunDoc, convA, CTX)) ?? {}),
    false,
    "WorkerRunDoc stores no question mirror",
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
    slot.details = { question: "simulated pending question" };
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
