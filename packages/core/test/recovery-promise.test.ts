import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  defineExtension,
  defineTask,
  InboxDoc,
  LiveDoc,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { WorkerRunDoc } from "../src/docs.ts";
import { storageHasUnfinishedWork } from "../src/project-session.ts";
import { routerOpening } from "../src/router-opening.ts";
import { routerTicketViewInTx } from "../src/router-tickets.ts";
import { requireTicketInTx } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  userCloseTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";
import { isWorkerCall } from "./task-fixture.ts";

const CTX = BACKGROUND_CONTEXT;

function userTexts(ctx: TranscriptContext): string[] {
  return ctx.messages.filter((message) => message.role === "user").map(messageText);
}

async function failWorkerWithRetainedM2(t: TestContext) {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const workerRequests: string[][] = [];
  let workerCalls = 0;
  const f = await openTestProject({
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses(async (ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      workerCalls++;
      workerRequests.push(userTexts(ctx));
      if (workerCalls === 1) {
        entered.resolve();
        await gate.promise;
        return reply("", {
          stopReason: "error",
          errorMessage: "Bad request: model rejected input",
        });
      }
      return reply("M3-REPLY");
    }, 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const ticket = await routerCreateTicket(p, { content: "# Retained guidance\n" });
  const sent = await routerSendTicket(
    p,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "Failing" },
    "INITIAL-ASSIGNMENT",
  );
  const workerId = sent.workerId;
  assert.ok(workerId);
  const convId = workerConversationId(workerId);
  await entered.promise;
  await routerSendTicket(p, ticket.id, { kind: "send", workerId }, "M2-RETAINED-GUIDANCE");
  assert.equal(
    (await p.harness.snapshot(InboxDoc, convId, CTX))?.items.length,
    1,
    "M2 is queued in Pi Inbox while first turn is held",
  );
  gate.resolve();
  await waitFor(async () => {
    const live = await p.harness.snapshot(LiveDoc, convId, CTX);
    const worker = await workerOf(p, ticket.id, workerId);
    return (
      live !== undefined &&
      live.run === undefined &&
      live.runFailure !== undefined &&
      worker.failure !== undefined
    );
  }, "Worker failed and failure was delivered");
  await p.settled();
  await p.root.waitForIdle(CTX);
  await p.configApplied();
  return { f, p, ticketId: ticket.id, workerId, convId, workerRequests };
}

test("retained guidance after model failure is idle, evictable, and runs only after explicit guidance in order", async (t) => {
  const { f, p, ticketId, workerId, convId, workerRequests } = await failWorkerWithRetainedM2(t);
  const inboxBefore = await p.harness.snapshot(InboxDoc, convId, CTX);
  assert.ok(
    inboxBefore?.items.some((item) => JSON.stringify(item).includes("M2-RETAINED-GUIDANCE")),
  );

  assert.equal(await p.needsRecovery(), false);
  assert.equal(await p.canEvict(), true);
  assert.equal(await storageHasUnfinishedWork(f.storage, CTX), false);

  const hotSnapshot = await p.snapshot();
  const hotTicket = await p.tickets.get(ticketId);
  assert.equal(hotTicket.workers[0]?.activity, "idle");
  assert.equal(hotTicket.workers[0]?.failure !== undefined, true);
  assert.equal(hotSnapshot.tickets[0]?.activity, "idle");
  assert.equal(hotSnapshot.counts.runningTickets, 0);

  const routerText = await p.harness.commit(
    async (tx) => routerTicketViewInTx(tx, await requireTicketInTx(tx, ticketId)),
    CTX,
  );
  assert.ok(routerText.includes(`Worker ${workerId} [idle]`), routerText);
  assert.ok(!routerText.includes("[queued]"), routerText);
  const opening = await routerOpening(p.harness, CTX);
  assert.ok(opening);
  assert.ok(opening.includes("[open, idle]"), opening);

  await assert.rejects(userCloseTicket(p, ticketId), { code: "ticket_busy" });

  const reopened = await f.restart(async (storage) => {
    assert.equal(await storageHasUnfinishedWork(storage, CTX), false);
  });
  await reopened.settled();
  await reopened.configApplied();
  assert.equal(await reopened.needsRecovery(), false);
  assert.equal(await reopened.canEvict(), true);
  assert.deepEqual((await reopened.snapshot()).tickets, hotSnapshot.tickets);
  assert.equal((await reopened.tickets.get(ticketId)).workers[0]?.activity, "idle");
  assert.ok(
    (await reopened.harness.snapshot(InboxDoc, convId, CTX))?.items.some((item) =>
      JSON.stringify(item).includes("M2-RETAINED-GUIDANCE"),
    ),
  );
  await assert.rejects(userCloseTicket(reopened, ticketId), { code: "ticket_busy" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(workerRequests.length, 1, "retained M2 did not start another inference");

  await routerSendTicket(reopened, ticketId, { kind: "send", workerId }, "M3-EXPLICIT-GUIDANCE");
  await waitFor(
    async () => (await reopened.tickets.result(ticketId, workerId)).text === "M3-REPLY",
    "explicit M3 answered",
  );
  assert.equal(workerRequests.length, 2);
  const texts = workerRequests[1] ?? [];
  const m2Index = texts.findIndex((text) => text.includes("M2-RETAINED-GUIDANCE"));
  const m3Index = texts.findIndex((text) => text.includes("M3-EXPLICIT-GUIDANCE"));
  assert.ok(m2Index >= 0 && m3Index > m2Index, `M2 must precede M3: ${JSON.stringify(texts)}`);
  assert.deepEqual((await reopened.harness.snapshot(InboxDoc, convId, CTX))?.items, []);
});

test("user stop keeps onAbort-keep guidance without queuing or recovery and explicit send places it first", async (t) => {
  const entered = Promise.withResolvers<void>();
  const workerRequests: string[][] = [];
  let workerCalls = 0;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx, options) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      workerCalls++;
      workerRequests.push(userTexts(ctx));
      if (workerCalls === 1) {
        entered.resolve();
        return new Promise((resolve) => {
          options?.signal?.addEventListener(
            "abort",
            () => resolve(reply("", { stopReason: "aborted" })),
            { once: true },
          );
        });
      }
      return reply("AFTER-STOP-REPLY");
    }, 10),
  });
  t.after(() => f.close());
  const p = f.project;
  const ticket = await routerCreateTicket(p, { content: "# Stop retention\n" });
  const sent = await routerSendTicket(
    p,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "Stopped" },
    "STOP-FIRST",
  );
  const workerId = sent.workerId;
  assert.ok(workerId);
  const convId = workerConversationId(workerId);
  await entered.promise;
  const conversation = await p.harness.conversation(convId, CTX);
  assert.ok(conversation);
  await p.harness.commit(
    (tx) =>
      conversation.admit(tx, {
        type: "input",
        content: "KEEP-ON-STOP-GUIDANCE",
        whenBusy: "followUp",
        onAbort: "keep",
      }),
    CTX,
  );
  await conversation.abort(CTX, { background: true });
  await conversation.waitForIdle(CTX);
  await p.settled();
  await p.configApplied();

  assert.equal((await p.harness.snapshot(LiveDoc, convId, CTX))?.runFailure?.reason, "aborted");
  assert.equal((await p.harness.snapshot(InboxDoc, convId, CTX))?.items.length, 1);
  assert.equal((await p.tickets.get(ticket.id)).workers[0]?.activity, "idle");
  assert.equal(await p.needsRecovery(), false);
  assert.equal(await p.canEvict(), true);
  assert.equal(await storageHasUnfinishedWork(f.storage, CTX), false);

  await routerSendTicket(p, ticket.id, { kind: "send", workerId }, "EXPLICIT-AFTER-STOP");
  await waitFor(
    async () => (await p.tickets.result(ticket.id, workerId)).text === "AFTER-STOP-REPLY",
    "explicit guidance after stop answered",
  );
  assert.equal(workerRequests.length, 2);
  const texts = workerRequests[1] ?? [];
  const keptIndex = texts.findIndex((text) => text.includes("KEEP-ON-STOP-GUIDANCE"));
  const nextIndex = texts.findIndex((text) => text.includes("EXPLICIT-AFTER-STOP"));
  assert.ok(keptIndex >= 0 && nextIndex > keptIndex, JSON.stringify(texts));
});

const SleeperTask = defineTask<Record<string, never>, { phase: "wait" }, null>({
  name: "test.recovery-sleeper",
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    wait: async (_task, runtime, context) => {
      await runtime.sleepUntil(runtime.now() + 60_000, { phase: "wait" }, context);
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
  },
});

test("an ordinary timed sleep with wake.at neither needs recovery nor blocks eviction or cold close", async (t) => {
  const f = await openTestProject({
    project: {
      extensions: [defineExtension({ name: "test.recovery-sleeper", tasks: [SleeperTask] })],
    },
    responses: fauxResponses(() => reply("ok"), 5),
  });
  t.after(() => f.close());
  const p = f.project;
  const taskId = await p.harness.commit(
    (tx) =>
      tx.createTask(
        SleeperTask,
        {},
        {
          ownership: { kind: "conversation" },
          conversationId: ROOT_CONVERSATION_ID,
          background: true,
        },
      ),
    CTX,
  );
  await waitFor(async () => {
    const record = await p.harness.getTask(taskId, CTX);
    return record?.state.status === "sleeping";
  }, "ordinary task sleeping");
  assert.notEqual(p.harness.wake().at, undefined);
  assert.equal(await p.needsRecovery(), false);
  assert.equal(await p.canEvict(), true);
  assert.equal(await storageHasUnfinishedWork(f.storage, CTX), false);
  await p.harness.abortTask(taskId, CTX);
  await p.harness.waitForTask(taskId, CTX);
});

async function failWorkerCleanupOnce(t: TestContext) {
  const { f, p, ticketId, workerId, convId } = await failWorkerWithRetainedM2(t);
  const original = p.harness.abortSubmission.bind(p.harness);
  let injected = false;
  let failedAt = 0;
  p.harness.abortSubmission = async (id, context, targetConversationId) => {
    const result = await original(id, context, targetConversationId);
    if (!injected) {
      injected = true;
      failedAt = Date.now();
      throw new Error("injected worker cleanup failure");
    }
    return result;
  };
  await p.tickets.closeWorker(ticketId, workerId);
  const cleanup = await (async () => {
    let found: Awaited<ReturnType<typeof p.harness.inspect>>["tasks"][number] | undefined;
    await waitFor(async () => {
      const inspection = await p.harness.inspect(CTX);
      found = inspection.tasks.find(
        (item) => item.record.kind === "eevee.worker-cleanup" && item.state.kind === "sleeping",
      );
      return found !== undefined;
    }, "cleanup task entered sleeping retry");
    p.harness.abortSubmission = original;
    assert.ok(found);
    return { record: found.record, state: found.state };
  })();
  assert.equal(cleanup.state.kind, "sleeping");
  assert.equal(
    (await p.harness.inspect(CTX)).submissions.length,
    0,
    "cleanup retry has no non-terminal Submissions",
  );
  assert.equal((await p.harness.snapshot(WorkerRunDoc, convId, CTX))?.stopping, true);
  assert.equal(p.harness.wake().active, false);
  assert.ok(failedAt > 0);
  return { f, p, convId, cleanupId: cleanup.record.id, failedAt };
}

test("worker cleanup retry sleeps one second without Submissions and still blocks eviction while owing retry", async (t) => {
  const { f, p, convId, cleanupId, failedAt } = await failWorkerCleanupOnce(t);
  assert.equal(await p.needsRecovery(), true);
  assert.equal(await p.canEvict(), false);
  assert.equal(await storageHasUnfinishedWork(f.storage, CTX), true);

  await waitFor(
    async () => (await p.harness.getTask(cleanupId, CTX))?.state.status === "terminal",
    "cleanup retry completed",
    5_000,
  );
  assert.ok(
    Date.now() - failedAt >= 900,
    `cleanup retried too early after ${Date.now() - failedAt}ms`,
  );
  assert.equal((await p.harness.snapshot(WorkerRunDoc, convId, CTX))?.stopping, undefined);
  assert.equal(await p.needsRecovery(), false);
});

test("a sleeping cleanup retry is recovered from storage after reopen without a second close", async (t) => {
  const { f, cleanupId, failedAt } = await failWorkerCleanupOnce(t);
  const reopened = await f.restart(async (storage) => {
    assert.equal(await storageHasUnfinishedWork(storage, CTX), true);
  });
  await waitFor(
    async () => (await reopened.harness.getTask(cleanupId, CTX))?.state.status === "terminal",
    "cleanup retry completed after reopen",
    5_000,
  );
  assert.ok(Date.now() - failedAt >= 900);
  assert.equal(await reopened.needsRecovery(), false);
});
