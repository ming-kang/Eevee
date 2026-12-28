import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  fauxAssistantMessage as reply,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { type ConversationId, type Harness, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import {
  parseNoticeData,
  TASK_NOTIFICATION_ENTRY_KIND,
  type TicketId,
  type WorkerId,
} from "@eevee/protocol";
import { submitInput } from "../src/agent-input.ts";
import { scheduledAgents } from "../src/agent-state.ts";
import { AgentScheduleDoc, RouterMessageEntry, WorkerRunDoc } from "../src/docs.ts";
import type { ProjectHandle } from "../src/index.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  messageText,
  openTestProject,
  routerCloseTicket,
  routerCloseWorker,
  routerCreateTicket,
  routerSendTicket,
  startTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";
import { injectTaskResult, isWorkerCall, rootWorkerReplies } from "./task-fixture.ts";

const CTX = BACKGROUND_CONTEXT;

function userTexts(ctx: TranscriptContext): string[] {
  return ctx.messages.filter((m) => m.role === "user").map(messageText);
}

function assertOrderedMarkers(texts: readonly string[], markers: readonly string[]): void {
  const indexes = markers.map((marker) => texts.findIndex((text) => text.includes(marker)));
  for (let i = 0; i < indexes.length; i++) {
    const cur = indexes[i];
    const prev = i > 0 ? indexes[i - 1] : undefined;
    assert.ok(
      cur !== undefined && cur >= 0 && (prev === undefined || prev < cur),
      `markers missing or out of order ${JSON.stringify(indexes)}: ${JSON.stringify(texts)}`,
    );
  }
}

function sendText(
  p: ProjectHandle,
  ticketId: TicketId,
  workerId: WorkerId,
  text: string,
  taskId?: number,
) {
  return routerSendTicket(p, ticketId, { kind: "send", workerId }, text, taskId);
}

function setQuota(config: Awaited<ReturnType<typeof openTestProject>>["config"], n: number) {
  config.update((current) => ({ ...current, limits: { ...current.limits, maxActiveWorkers: n } }));
}

async function workerBodies(p: ProjectHandle, workerId: WorkerId) {
  return (await rootWorkerReplies(p)).filter((r) => r.workerId === workerId).map((r) => r.body);
}

async function workerStatuses(p: ProjectHandle, workerId: WorkerId) {
  return (await rootWorkerReplies(p)).filter((r) => r.workerId === workerId).map((r) => r.status);
}

function submissionFor(conversationId: ConversationId, requestId: string, harness: Harness) {
  return harness.commit((tx) => tx.submissionByRequest(conversationId, requestId), CTX);
}

function observeActivation(harness: Harness, conversationId: ConversationId) {
  const started = Promise.withResolvers<void>();
  const observation = harness.observeCommits({
    advance: ({ changes }) => {
      if (
        changes.some(
          (change) =>
            change.type === "document" &&
            change.kind === "change" &&
            change.record.kind === LiveDoc.definition.kind &&
            change.conversationId === conversationId &&
            (change.value as { run?: unknown }).run !== undefined,
        )
      )
        started.resolve();
    },
    end: () => {},
  });
  return { started: started.promise, detach: () => observation.detach() };
}

for (const outcome of ["close", "fail", "recovery"] as const) {
  test(`a queued peer survives reopen and releases the collected answer on ${outcome}`, async (t) => {
    const hold = Promise.withResolvers<void>();
    const f = await openTestProject({
      project: { settings: { retry: { enabled: false } } },
      responses: fauxResponses(async (ctx) => {
        if (!isWorkerCall(ctx)) {
          await hold.promise;
          return reply("Noted.");
        }
        const inputs = userTexts(ctx);
        if (!inputs.some((text) => text.includes("SECOND"))) return reply("First evidence");
        if (outcome !== "recovery")
          return reply("", { stopReason: "error", errorMessage: "Second failed" });
        return inputs.at(-1)?.includes("More context")
          ? reply("Partial", { stopReason: "length" })
          : reply("Recovered");
      }),
    });
    t.after(async () => {
      hold.resolve();
      await f.close();
    });
    const p = f.project;
    await p.router.send("Dispatch.");
    const { id, workerId } = await startTicket(p, { title: "First", prompt: "FIRST" });
    await waitFor(
      async () => (await workerOf(p, id, workerId)).reply !== undefined,
      "first reply collected",
    );
    await assert.rejects(routerCloseTicket(p, id), /undelivered result/);
    setQuota(f.config, 0);
    const { workerId: second } = await routerSendTicket(
      p,
      id,
      { kind: "start", profile: "Balanced", title: "Second" },
      "SECOND",
    );
    await sendText(p, id, second, "More context", 991_800);
    hold.resolve();
    await p.root.waitForIdle(CTX);
    await p.settled();
    assert.deepEqual(await rootWorkerReplies(p), []);
    const reopened = await f.restart();
    await sendText(reopened, id, second, "More context", 991_800);
    const batches = (await reopened.harness.snapshot(AgentScheduleDoc, CTX))?.batches;
    assert.equal(batches?.length, 1);
    assert.equal(batches[0]?.waiting.length, 2);
    assert.equal(batches[0]?.replies[0]?.workerId, workerId);
    if (outcome === "close") await routerCloseWorker(reopened, second);
    else setQuota(f.config, 1);
    await waitFor(() => isProjectQuiet(reopened), "batch released");
    assert.deepEqual(await workerBodies(reopened, workerId), ["First evidence"]);
    if (outcome === "recovery")
      assert.deepEqual(await workerBodies(reopened, second), ["Recovered"]);
    else
      assert.deepEqual(
        await workerStatuses(reopened, second),
        outcome === "close" ? [] : ["failed"],
      );
    assert.equal((await reopened.harness.snapshot(AgentScheduleDoc, CTX))?.batches, undefined);
    assert.equal(
      (await conversationEntries(reopened.root)).filter(
        (entry) => parseNoticeData(entry.data)?.type === "worker_replies",
      ).length,
      1,
    );
  });
}

test("activation batch keeps first model request ordered and leaves late steer behind the boundary", async (t) => {
  const workerRequests: string[][] = [];
  const lateSent = Promise.withResolvers<void>();
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses(async (ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      workerRequests.push(userTexts(ctx));
      if (workerRequests.length === 1) {
        await lateSent.promise;
        return reply("FIRST-BATCH-ANSWER");
      }
      return reply("LATE-ANSWER");
    }, 20),
  });
  t.after(async () => {
    lateSent.resolve();
    await f.close();
  });
  const p = f.project;
  const created = await routerCreateTicket(p, { content: "# Batch activation\n" });
  const { workerId } = await routerSendTicket(
    p,
    created.id,
    { kind: "start", profile: "Balanced", title: "BatchWorker" },
    "ASSIGNMENT-CORE-GOAL",
    991_001,
  );
  await sendText(p, created.id, workerId, "M2-DO-NOT-TOUCH-FILES", 991_002);
  await sendText(p, created.id, workerId, "M3-CONTEXT-NOTE", 991_003);
  await sendText(p, created.id, workerId, "M4-ACCEPTANCE", 991_004);

  const convId = workerConversationId(workerId);
  const conv = await p.harness.conversation(convId, CTX);
  assert.ok(conv);
  await assert.rejects(
    p.harness.commit(
      (tx) =>
        submitInput(tx, p.root, {
          kind: "message",
          conversationId: convId,
          content: "Not for the Router",
          requestId: "wrong-conversation",
        }),
      CTX,
    ),
    /another conversation/,
  );
  const queued = await p.harness.snapshot(AgentScheduleDoc, CTX);
  assert.equal(scheduledAgents(queued).size, 1, "one scheduling position per Worker");
  assert.equal(queued?.items.length, 4);
  assert.deepEqual(await conversationEntries(conv), [], "no visible history before activation");

  const activation = observeActivation(p.harness, convId);
  t.after(activation.detach);

  setQuota(f.config, 1);
  await activation.started;
  const lateDispatch = sendText(
    p,
    created.id,
    workerId,
    "LATE-GUIDANCE-AFTER-ACTIVATION",
    991_005,
  ).then(() => lateSent.resolve());

  await waitFor(() => isProjectQuiet(p), "batch and LATE settled", 15_000);
  await lateDispatch;
  assert.equal(workerRequests.length, 2, "one run for batch, one run for LATE");
  assertOrderedMarkers(workerRequests[0] ?? [], [
    "ASSIGNMENT-CORE-GOAL",
    "M2-DO-NOT-TOUCH-FILES",
    "M3-CONTEXT-NOTE",
    "M4-ACCEPTANCE",
  ]);
  assert.equal(
    workerRequests[0]?.some((text) => text.includes("LATE-GUIDANCE")),
    false,
  );

  const runState = await p.harness.snapshot(WorkerRunDoc, convId, CTX);
  const entries = await conversationEntries(conv);
  const assignmentEntry = entries.find((e) => e.id === runState?.assignmentEntryId);
  assert.equal(assignmentEntry?.kind, RouterMessageEntry.kind);
  assert.ok(assignmentEntry?.model?.some((m) => messageText(m).includes("ASSIGNMENT-CORE-GOAL")));
  for (const taskId of [991_002, 991_003, 991_004]) {
    const receipt = await submissionFor(convId, `eevee.worker-input:${taskId}`, p.harness);
    assert.equal(receipt?.type === "write" && receipt.status, "done");
  }
  const head = await submissionFor(convId, "eevee.worker-input:991001", p.harness);
  assert.equal(head?.type === "input" && head.status, "done");

  assert.deepEqual(await workerBodies(p, workerId), ["FIRST-BATCH-ANSWER", "LATE-ANSWER"]);
  const reopened = await f.restart();
  await reopened.settled();
  await reopened.harness.waitForIdle(CTX);
  assert.deepEqual(await workerBodies(reopened, workerId), ["FIRST-BATCH-ANSWER", "LATE-ANSWER"]);
});

test("requestId dedupe holds before and after activation and busy input stays native steer", async (t) => {
  const seen: string[][] = [];
  const secondEntered = Promise.withResolvers<void>();
  const holdSecond = Promise.withResolvers<void>();
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses(async (ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      seen.push(userTexts(ctx));
      if (seen.length === 2) {
        secondEntered.resolve();
        await holdSecond.promise;
      }
      return reply(`ANSWER-${seen.length}`);
    }, 10),
  });
  t.after(async () => {
    holdSecond.resolve();
    await f.close();
  });
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Idem", prompt: "ASSIGN-IDEM" });
  await sendText(p, id, workerId, "FOLLOW-1", 992_001);
  await sendText(p, id, workerId, "FOLLOW-1", 992_001);
  await assert.rejects(sendText(p, id, workerId, "FOLLOW-1-DUP-TASK", 992_001), {
    code: "idempotency_mismatch",
  });
  const convId = workerConversationId(workerId);
  const conv = await p.harness.conversation(convId, CTX);
  assert.ok(conv);
  const submitDup = () =>
    p.harness.commit(
      (tx) =>
        submitInput(tx, conv, {
          kind: "message",
          conversationId: convId,
          requestId: "manual-dup-request",
          content: "DUP-MESSAGE-ONCE",
        }),
      CTX,
    );
  for (let i = 0; i < 3; i++) await submitDup();

  setQuota(f.config, 1);
  await waitFor(
    async () => (await workerOf(p, id, workerId)).reply?.summary === "ANSWER-1",
    "batch 1 answered",
  );
  for (let i = 0; i < 3; i++) await submitDup();
  await routerSendTicket(p, id, { kind: "send", workerId }, "SECOND-RUN-GATE", 992_002);
  await secondEntered.promise;
  await sendText(p, id, workerId, "MID-RUN-NATIVE-STEER", 992_003);
  await p.settled();

  assert.equal(seen.length, 2, "settled requestId resubmission did not start an extra run");
  const inbox = await p.harness.snapshot(InboxDoc, convId, CTX);
  assert.ok(
    inbox?.items.some(
      (item) => item.mode === "steer" && JSON.stringify(item).includes("MID-RUN-NATIVE-STEER"),
    ),
  );
  assert.equal(
    (await p.harness.snapshot(AgentScheduleDoc, CTX))?.items.filter(
      (i) => i.conversationId === convId,
    ).length,
    0,
  );
  holdSecond.resolve();
  await waitFor(() => isProjectQuiet(p), "all runs settled", 10_000);

  assertOrderedMarkers(seen[0] ?? [], ["ASSIGN-IDEM", "FOLLOW-1", "DUP-MESSAGE-ONCE"]);
  assert.equal(seen[0]?.filter((text) => text.includes("FOLLOW-1")).length, 1);
  const entries = await conversationEntries(conv);
  assert.equal(
    entries.filter((e) => (e.model ?? []).some((m) => messageText(m).includes("DUP-MESSAGE-ONCE")))
      .length,
    1,
  );
  const allSubs = await f.storage.scanSubmissions({ conversationId: convId }, 50, undefined, CTX);
  assert.equal(
    allSubs.items.filter((s) => s.status === "queued" || s.status === "placed").length,
    0,
  );
});

test("one slot per Worker FIFO fairness and concurrent close protection", async (t) => {
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const started: string[] = [];
  let w2FirstRequest: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    responses: fauxResponses(async (ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const texts = userTexts(ctx);
      const label = ["W1", "W2", "W3"].find((tag) =>
        texts.some((text) => text.includes(`${tag}-ASSIGN`)),
      );
      if (label === "W2" && w2FirstRequest.length === 0) w2FirstRequest = texts;
      if (label) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (!gates.has(label)) {
            started.push(label);
            gates.set(label, Promise.withResolvers<void>());
          }
          await gates.get(label)?.promise;
        } finally {
          inFlight--;
        }
      }
      return reply(`${label ?? "W?"}-DONE`);
    }, 20),
  });
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve();
    await f.close();
  });
  const p = f.project;
  await startTicket(p, { title: "W1", prompt: "W1-ASSIGN" });
  await waitFor(() => started.includes("W1"), "W1 holds slot");
  const t2 = await routerCreateTicket(p, { content: "# T2\n" });
  const w2 = await routerSendTicket(
    p,
    t2.id,
    { kind: "start", profile: "Balanced", title: "W2" },
    "W2-ASSIGN",
    993_001,
  );
  const t3 = await routerCreateTicket(p, { content: "# T3\n" });
  const w3 = await routerSendTicket(
    p,
    t3.id,
    { kind: "start", profile: "Balanced", title: "W3" },
    "W3-ASSIGN",
    993_002,
  );
  await sendText(p, t2.id, w2.workerId, "W2-M2-GUIDE", 993_003);
  await waitFor(
    async () => ((await p.harness.snapshot(AgentScheduleDoc, CTX))?.items.length ?? 0) === 3,
    "three inputs queued",
  );
  const positions = [...scheduledAgents(await p.harness.snapshot(AgentScheduleDoc, CTX))];
  assert.deepEqual(positions, [
    workerConversationId(w2.workerId),
    workerConversationId(w3.workerId),
  ]);
  await assert.rejects(routerCloseTicket(p, t2.id), { code: "ticket_busy" });

  await Promise.all([
    routerCloseWorker(p, w3.workerId),
    sendText(p, t3.id, w3.workerId, "W3-LATE-BEFORE-CLOSE").then(
      () => "sent",
      (error: { code?: string }) => {
        assert.equal(error.code, "ticket_busy");
        return "rejected";
      },
    ),
  ]);
  gates.get("W1")?.resolve();
  await waitFor(() => started.includes("W2"), "W2 starts after W1");
  await p.settled();
  await p.harness.commit(async () => {}, CTX);
  await p.settled();
  assert.deepEqual(started, ["W1", "W2"], "closed W3 never starts while W2 occupies slot");
  gates.get("W2")?.resolve();
  await waitFor(() => isProjectQuiet(p), "quiet after W2", 10_000);

  assert.ok(maxInFlight <= 1);
  assertOrderedMarkers(w2FirstRequest, ["W2-ASSIGN", "W2-M2-GUIDE"]);
  assert.equal((await p.tickets.get(t2.id)).closedAt, undefined);
  const w3After = await workerOf(p, t3.id, w3.workerId);
  assert.ok(w3After.closedAt !== undefined && w3After.reply === undefined);
  const w3Conv = await p.harness.conversation(workerConversationId(w3.workerId), CTX);
  assert.ok(w3Conv);
  assert.ok(
    !(await conversationEntries(w3Conv)).some((e) =>
      (e.model ?? []).some((m) => messageText(m).includes("W3-LATE-BEFORE-CLOSE")),
    ),
  );

  const reopened = await f.restart();
  await reopened.settled();
  await reopened.harness.waitForIdle(CTX);
  assert.deepEqual(started, ["W1", "W2"]);
});

test("failed Worker retained Inbox joins next guidance in one run once across restarts", async (t) => {
  const firstEntered = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const recoveryRequests: string[][] = [];
  let workerCalls = 0;
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses(async (ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      workerCalls++;
      if (workerCalls === 1) {
        firstEntered.resolve();
        await releaseFirst.promise;
        return reply("", { stopReason: "error", errorMessage: "KEEP-INBOX-MODEL-FAIL" });
      }
      recoveryRequests.push(userTexts(ctx));
      return reply("RECOVERED-WITH-RETAINED-INBOX");
    }, 20),
  });
  t.after(async () => {
    releaseFirst.resolve();
    await f.close();
  });
  const p = f.project;
  const { id, workerId } = await startTicket(p, {
    title: "KeepInbox",
    prompt: "FIRST-FAILING-ASSIGN",
  });
  await firstEntered.promise;
  const convId = workerConversationId(workerId);

  await sendText(p, id, workerId, "RETAINED-M-KEEP", 994_001);
  await injectTaskResult(p, convId, "RETAINED-TASK-NOTICE", "test.keep-inbox.task");
  assert.deepEqual(
    (await p.harness.snapshot(InboxDoc, convId, CTX))?.items.map((item) => item.mode),
    ["steer", "steer"],
  );
  releaseFirst.resolve();
  await waitFor(
    async () =>
      (await rootWorkerReplies(p)).some((r) => r.workerId === workerId && r.status === "failed"),
    "failure delivered",
  );
  await p.settled();
  assert.equal((await p.harness.snapshot(InboxDoc, convId, CTX))?.items.length, 2);
  const conv = await p.harness.conversation(convId, CTX);
  assert.ok(conv);
  assert.ok(
    !(await conversationEntries(conv)).some((e) =>
      (e.model ?? []).some((m) => messageText(m).includes("RETAINED-M-KEEP")),
    ),
  );

  const reopened = await f.restart();
  await reopened.settled();
  await reopened.harness.waitForIdle(CTX);
  assert.equal(workerCalls, 1, "reopen alone does not run retained Inbox");
  await sendText(reopened, id, workerId, "EXPLICIT-RETRY-AFTER-KEEP", 994_002);
  await waitFor(() => isProjectQuiet(reopened), "recovery settled", 10_000);

  assert.equal(recoveryRequests.length, 1);
  assertOrderedMarkers(recoveryRequests[0] ?? [], [
    "RETAINED-M-KEEP",
    "RETAINED-TASK-NOTICE",
    "EXPLICIT-RETRY-AFTER-KEEP",
  ]);
  for (const requestId of [
    "eevee.worker-input:994001",
    "test.keep-inbox.task",
    "eevee.worker-input:994002",
  ]) {
    const sub = await submissionFor(convId, requestId, reopened.harness);
    assert.equal(sub?.type === "input" && sub.status, "done");
  }
  assert.equal((await reopened.harness.snapshot(InboxDoc, convId, CTX))?.items.length, 0);
  assert.deepEqual(await workerStatuses(reopened, workerId), ["failed", "replied"]);

  const again = await f.restart();
  await again.settled();
  await again.harness.waitForIdle(CTX);
  assert.equal(workerCalls, 2);
  assert.deepEqual(await workerStatuses(again, workerId), ["failed", "replied"]);
});

test("failed batch companions stay recorded without fake answers and later task never overtakes queued retry", async (t) => {
  let workerCalls = 0;
  let retryUsers: string[] = [];
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses(async (ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      workerCalls++;
      if (workerCalls === 1)
        return reply("", { stopReason: "error", errorMessage: "BATCH-MODEL-FAIL" });
      retryUsers = userTexts(ctx);
      return reply("BATCH-RETRY-OK");
    }, 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const created = await routerCreateTicket(p, { content: "# FailBatch\n" });
  const { workerId } = await routerSendTicket(
    p,
    created.id,
    { kind: "start", profile: "Balanced", title: "FailBatchW" },
    "FAIL-ASSIGN",
    995_001,
  );
  await sendText(p, created.id, workerId, "FAIL-COMPANION-M2", 995_002);
  const convId = workerConversationId(workerId);
  const conv = await p.harness.conversation(convId, CTX);
  assert.ok(conv);

  setQuota(f.config, 1);
  await waitFor(
    async () =>
      (await rootWorkerReplies(p)).some((r) => r.workerId === workerId && r.status === "failed"),
    "batch failure delivered",
  );
  await p.settled();
  assert.equal(workerCalls, 1);
  const headSub = await submissionFor(convId, "eevee.worker-input:995001", p.harness);
  const companionSub = await submissionFor(convId, "eevee.worker-input:995002", p.harness);
  assert.equal(headSub?.type === "input" && headSub.status, "unanswered");
  assert.equal(companionSub?.type === "write" && companionSub.status, "done");
  assert.ok(companionSub && "entry" in companionSub);
  assert.ok(
    (await conversationEntries(conv)).some(
      (e) => e.id === (companionSub?.type === "write" ? companionSub.entry : 0),
    ),
  );

  await injectTaskResult(p, convId, "PASSIVE-TASK-AFTER-BATCH-FAIL", "test.batch-fail.task");
  await p.settled();
  assert.equal(workerCalls, 1, "passive failure-window task does not auto-run");

  setQuota(f.config, 0);
  await sendText(p, created.id, workerId, "EXPLICIT-RETRY-BATCH-FAIL", 995_003);
  await injectTaskResult(p, convId, "RESULT-AFTER-RETRY", "test.batch-fail.retry-task");
  setQuota(f.config, 1);
  await waitFor(() => isProjectQuiet(p), "batch retry settled", 10_000);

  assert.equal(workerCalls, 2);
  assert.equal((await p.tickets.result(created.id, workerId)).text, "BATCH-RETRY-OK");
  assertOrderedMarkers(retryUsers, [
    "FAIL-ASSIGN",
    "FAIL-COMPANION-M2",
    "PASSIVE-TASK-AFTER-BATCH-FAIL",
    "EXPLICIT-RETRY-BATCH-FAIL",
    "RESULT-AFTER-RETRY",
  ]);
  assert.equal(retryUsers.filter((text) => text.includes("FAIL-COMPANION-M2")).length, 1);
  assert.deepEqual(await workerStatuses(p, workerId), ["failed", "replied"]);
  assert.equal((await workerOf(p, created.id, workerId)).failure, undefined);
  const runState = await p.harness.snapshot(WorkerRunDoc, convId, CTX);
  const assignmentEntry = (await conversationEntries(conv)).find(
    (e) => e.id === runState?.assignmentEntryId,
  );
  assert.ok(
    assignmentEntry?.model?.some((m) => messageText(m).includes("FAIL-ASSIGN")) &&
      !assignmentEntry.model.some((m) => messageText(m).includes("FAIL-COMPANION-M2")),
  );
});

test("deferred results enter a running Router's steer inbox instead of waiting for another schedule change", async (t) => {
  const hold = Promise.withResolvers<void>();
  const calls: string[][] = [];
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses(async (ctx) => {
      calls.push(userTexts(ctx));
      await hold.promise;
      return reply("Noted.");
    }),
  });
  t.after(() => {
    hold.resolve();
    return f.close();
  });
  const { root, harness } = f.project;
  const results = ["first delayed result", "second delayed result"];
  await harness.commit(async (tx) => {
    await root.admit(tx, { type: "input", content: "Resume the previous turn." });
    const schedule = await tx.doc(AgentScheduleDoc);
    for (const content of results) {
      schedule.items.push({
        kind: "task",
        conversationId: root.id,
        requestId: content,
        content,
        entry: { kind: TASK_NOTIFICATION_ENTRY_KIND },
      });
    }
  }, CTX);
  await waitFor(() => calls.length === 1, "Router generating");
  await f.project.settled();
  const inbox = await harness.snapshot(InboxDoc, root.id, CTX);
  assert.deepEqual(
    inbox?.items.map((item) => item.mode),
    ["steer", "steer"],
  );
  assert.equal((await harness.snapshot(AgentScheduleDoc, CTX))?.items.length, 0);
  hold.resolve();
  await root.waitForIdle(CTX);
  assert.equal(calls.length, 2);
  assertOrderedMarkers(calls[1] ?? [], results);
});

test("reopen preserves queued batch and admits router shutdown defer natively without worker quota", async (t) => {
  const workerRequests: string[][] = [];
  const routerDeferSeen = Promise.withResolvers<void>();
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses((ctx) => {
      if (!isWorkerCall(ctx)) {
        if (ctx.messages.some((m) => messageText(m).includes("ROOT-SHUTDOWN-DEFER"))) {
          routerDeferSeen.resolve();
          return reply("ROUTER-DEFER-ACK");
        }
        return reply("Router ack.");
      }
      workerRequests.push(userTexts(ctx));
      return reply("REOPENED-BATCH-ANSWER");
    }, 10),
  });
  t.after(() => f.close());
  const p = f.project;
  const created = await routerCreateTicket(p, { content: "# ReopenQueue\n" });
  const { workerId } = await routerSendTicket(
    p,
    created.id,
    { kind: "start", profile: "Balanced", title: "ReopenW" },
    "REOPEN-ASSIGN",
    996_001,
  );
  await sendText(p, created.id, workerId, "REOPEN-M2", 996_002);
  const convId = workerConversationId(workerId);
  await injectTaskResult(p, convId, "REOPEN-TASK-NOTICE", "test.reopen.task");
  await p.harness.commit(
    (tx) =>
      submitInput(
        tx,
        p.root,
        {
          kind: "task",
          conversationId: p.root.id,
          requestId: "test.root.shutdown-defer",
          content: "ROOT-SHUTDOWN-DEFER",
          entry: {
            kind: TASK_NOTIFICATION_ENTRY_KIND,
            data: { command: "echo defer", status: "cancelled" },
          },
        },
        "defer",
      ),
    CTX,
  );

  const first = await f.restart();
  await routerDeferSeen.promise;
  await first.root.waitForIdle(CTX);
  await first.settled();
  assert.equal(workerRequests.length, 0, "zero quota still starts no Worker");
  const afterDefer = (await first.harness.snapshot(AgentScheduleDoc, CTX))?.items ?? [];
  assert.equal(afterDefer.filter((i) => i.conversationId === convId).length, 3);
  assert.equal(
    afterDefer.some((i) => i.conversationId === p.root.id),
    false,
    "Router defer consumed natively",
  );
  assert.ok(
    (await conversationEntries(first.root)).some(
      (e) =>
        e.kind === TASK_NOTIFICATION_ENTRY_KIND &&
        JSON.stringify(e.model).includes("ROOT-SHUTDOWN-DEFER"),
    ),
  );

  setQuota(f.config, 3);
  const reopened = await f.restart();
  await waitFor(() => isProjectQuiet(reopened), "batch runs after quota increase", 10_000);
  assert.equal(workerRequests.length, 1);
  assertOrderedMarkers(workerRequests[0] ?? [], [
    "REOPEN-ASSIGN",
    "REOPEN-M2",
    "REOPEN-TASK-NOTICE",
  ]);
  const reopenedConv = await reopened.harness.conversation(convId, CTX);
  assert.ok(reopenedConv);
  const taskEntry = (await conversationEntries(reopenedConv)).find((e) =>
    (e.model ?? []).some((m) => messageText(m).includes("REOPEN-TASK-NOTICE")),
  );
  assert.equal(taskEntry?.kind, TASK_NOTIFICATION_ENTRY_KIND);
  const taskReceipt = await submissionFor(convId, "test.reopen.task", reopened.harness);
  assert.equal(taskReceipt?.type === "write" && taskReceipt.status, "done");
  assert.deepEqual(await workerBodies(reopened, workerId), ["REOPENED-BATCH-ANSWER"]);
});

test("guidance queued behind busy Workers survives a restart and activates in order within quota", async (t) => {
  const TAGS = ["HOLD-1", "HOLD-2", "GUIDED", "SECOND", "THIRD"];
  const requests = new Map<string, string[][]>(TAGS.map((tag) => [tag, []]));
  const releaseHolders = Promise.withResolvers<void>();
  const releaseQueued = Promise.withResolvers<void>();
  let inFlight = 0;
  let maxInFlight = 0;
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 2 } },
    responses: fauxResponses(async (ctx, options) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const texts = userTexts(ctx);
      const tag = TAGS.find((name) => texts.some((text) => text.includes(`${name}-ASSIGN`)));
      assert.ok(tag);
      const seen = requests.get(tag);
      seen?.push(texts);
      if (tag === "HOLD-1" && seen?.length === 1)
        return reply([call("message_router", { message: "MID-RUN-NOTE" })], {
          stopReason: "toolUse",
        });
      const answer = `${tag}-ANSWER-${seen?.length}`;
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      const aborted = Promise.withResolvers<void>();
      options?.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
      const gate = tag.startsWith("HOLD") ? releaseHolders : releaseQueued;
      await Promise.race([gate.promise, aborted.promise]);
      inFlight--;
      return options?.signal?.aborted ? reply("", { stopReason: "aborted" }) : reply(answer);
    }),
  });
  t.after(async () => {
    releaseHolders.resolve();
    releaseQueued.resolve();
    await f.close();
  });
  const count = (tag: string) => requests.get(tag)?.length ?? 0;
  const start = (tag: string) =>
    startTicket(f.project, { title: tag, prompt: `${tag}-ASSIGN` }).then(({ id, workerId }) => ({
      id,
      workerId,
    }));
  const holders = [await start("HOLD-1"), await start("HOLD-2")];
  await waitFor(() => count("HOLD-1") === 2 && count("HOLD-2") === 1, "quota occupied");
  const guided = await start("GUIDED");
  await sendText(f.project, guided.id, guided.workerId, "GUIDE-2");
  const others = [await start("SECOND"), await start("THIRD")];
  await sendText(f.project, guided.id, guided.workerId, "GUIDE-3");
  await f.project.settled();

  const p = await f.restart();
  await waitFor(
    () => count("HOLD-1") === 3 && count("HOLD-2") === 2,
    "interrupted holders resumed without repeating the finished tool call",
  );
  await p.settled();
  assert.equal(count("GUIDED") + count("SECOND") + count("THIRD"), 0, "quota still occupied");

  const activation = observeActivation(p.harness, workerConversationId(guided.workerId));
  t.after(activation.detach);
  releaseHolders.resolve();
  await activation.started;
  await sendText(p, guided.id, guided.workerId, "LATE-GUIDANCE");
  await waitFor(() => count("GUIDED") + count("SECOND") === 2, "two queued Workers running");
  await p.settled();
  assert.equal(count("THIRD"), 0, "third Worker waits for quota");
  releaseQueued.resolve();
  await waitFor(() => isProjectQuiet(p), "all Workers settled");

  const [first, second, ...rest] = requests.get("GUIDED") ?? [];
  const early = ["GUIDED-ASSIGN", "GUIDE-2", "GUIDE-3"];
  assertOrderedMarkers(first ?? [], early);
  assert.equal(
    first?.some((text) => text.includes("LATE-GUIDANCE")),
    false,
  );
  assertOrderedMarkers(second ?? [], [...early, "LATE-GUIDANCE"]);
  assert.equal(rest.length, 0);
  assert.equal(maxInFlight, 2);

  const assertDelivered = async (project: ProjectHandle) => {
    assert.deepEqual(await workerBodies(project, guided.workerId), [
      "GUIDED-ANSWER-1",
      "GUIDED-ANSWER-2",
    ]);
    for (const { workerId } of [...holders, ...others])
      assert.equal((await workerBodies(project, workerId)).length, 1);
    const notes = (await conversationEntries(project.root)).filter((entry) => {
      const notice = parseNoticeData(entry.data);
      return notice?.type === "ticket_message" && notice.body === "MID-RUN-NOTE";
    });
    assert.equal(notes.length, 1);
  };
  await assertDelivered(p);
  const reopened = await f.restart();
  await reopened.settled();
  await reopened.harness.waitForIdle(CTX);
  await assertDelivered(reopened);
});
