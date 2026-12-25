import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  getSystemMessageText,
  fauxAssistantMessage as reply,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  type ConversationId,
  createRegistry,
  Harness,
  LiveDoc,
  type TaskId,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  BackgroundTaskId,
  parseNoticeData,
  TASK_NOTIFICATION_ENTRY_KIND,
  TicketId,
  WorkerId,
} from "@eevee/protocol";
import { TicketDoc, WorkerRunDoc } from "../src/docs.ts";
import { RunScheduler } from "../src/run-scheduler.ts";
import { deliverTaskCompletionInTx } from "../src/task-events.ts";
import { recordTicketRevision } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

function watchFailureWindow(harness: Pick<Harness, "observeCommits">) {
  const reached = Promise.withResolvers<ConversationId>();
  let resolved = false;
  const observation = harness.observeCommits({
    end: () => {},
    advance: ({ changes }) => {
      for (const change of changes) {
        if (
          resolved ||
          change.type !== "document" ||
          change.kind !== "change" ||
          change.record.kind !== LiveDoc.definition.kind ||
          change.conversationId === undefined
        )
          continue;
        if (change.value.run === undefined && change.value.runFailure !== undefined) {
          resolved = true;
          reached.resolve(change.conversationId);
        }
      }
    },
  });
  return { reached: reached.promise, detach: () => observation.detach() };
}

function isWorkerCtx(ctx: TranscriptContext): boolean {
  const system = ctx.messages[0];
  return system?.role === "system" && getSystemMessageText(system).includes("Eevee Worker");
}

test("natural task result during unsettled runFailure only writes model-visible context; failure settles once and later retry sees result", async (t) => {
  let taskDrivenRuns = 0;
  let sawTaskTailOnLaterRetry = false;
  const f = await openTestProject({
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses((ctx: TranscriptContext) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (!isWorkerCtx(ctx)) return reply("Router noted.");
      if (text.endsWith("Fail initial work.")) {
        return reply("", { stopReason: "error", errorMessage: "injected provider failure" });
      }
      if (text.endsWith("LATE EXPLICIT RETRY")) {
        sawTaskTailOnLaterRetry = ctx.messages.some(
          (m) => m.role === "user" && messageText(m).includes("BG_TAIL_AFTER_FAILURE"),
        );
        return reply("LATE_RETRY_REPLY");
      }
      if (text.includes("BG_TAIL_AFTER_FAILURE")) {
        taskDrivenRuns++;
        return reply("SHOULD_NOT_AUTO_RUN");
      }
      return reply("Unexpected.");
    }, 30),
  });
  t.after(() => f.close());
  const p = f.project;
  const window = watchFailureWindow(p.harness);
  const a = await startTicket(p, { title: "FailTask", prompt: "Fail initial work." });
  const convId = workerConversationId(a.workerId);
  const foundConvId = await window.reached;
  window.detach();
  assert.equal(foundConvId, convId);

  const conversation = await p.harness.conversation(convId, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  let inWindow = false;
  await p.harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, convId);
    inWindow = live.run === undefined && live.runFailure !== undefined;
    await deliverTaskCompletionInTx(tx, conversation, {
      conversationId: convId,
      content: "Background task task-1 completed with code 0. BG_TAIL_AFTER_FAILURE",
      requestId: "test.failure-window.task-1",
      data: {
        taskId: BackgroundTaskId.from(1),
        command: "echo BG_TAIL_AFTER_FAILURE",
        status: "completed",
        exitCode: 0,
      },
    });
  }, BACKGROUND_CONTEXT);
  assert.ok(inWindow, "task result injected while runFailure present and unsettled");

  await waitFor(
    async () => (await p.tickets.get(a.id)).workers[0]?.failure !== undefined,
    "failure recorded on worker",
  );
  await p.settled();
  await waitFor(() => isProjectQuiet(p), "project quiet after failure settle");

  const ticket = await p.tickets.get(a.id);
  assert.equal(ticket.workers[0]?.closedAt, undefined);
  assert.equal(ticket.activeTasks, 0);
  const { events } = await p.tickets.events(a.id);
  const failedEnds = events.filter((e) => e.type === "run.ended" && e.data.outcome === "failed");
  assert.equal(failedEnds.length, 1, "one failure run.ended event");

  const { items: rootItems } = await p.root.entries(
    { order: "ascending" },
    300,
    undefined,
    BACKGROUND_CONTEXT,
  );
  const failedNotices = rootItems.flatMap((entry) => {
    const data = parseNoticeData(entry.data);
    return data?.type === "worker_replies"
      ? data.replies.filter((r) => r.workerId === a.workerId && r.status === "failed")
      : [];
  });
  assert.equal(failedNotices.length, 1, "one failure reply notice to Router");

  const state = await p.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT);
  assert.equal(state?.runStartedAt, undefined);
  assert.equal(state?.queue, undefined, "passive task result did not create retry queue");
  const live = await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
  assert.equal(live?.run, undefined, "no automatic run started from task result");
  assert.equal(taskDrivenRuns, 0, "task result never drove a model run before explicit retry");

  const { items: workerEntries } = await p.tickets.entries(
    a.id,
    a.workerId,
    { order: "ascending" },
    100,
  );
  const taskEntries = workerEntries.filter((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND);
  assert.equal(taskEntries.length, 1, "task result persisted once as model-visible context");
  assert.ok(JSON.stringify(taskEntries[0]).includes("BG_TAIL_AFTER_FAILURE"));

  await routerSendTicket(p, a.id, { kind: "send", workerId: a.workerId }, "LATE EXPLICIT RETRY");
  await waitFor(
    async () => (await p.tickets.result(a.id, a.workerId)).text === "LATE_RETRY_REPLY",
    "later explicit retry replies",
  );
  assert.equal(sawTaskTailOnLaterRetry, true, "later explicit retry saw task result in context");
  assert.equal(taskDrivenRuns, 0);
});

test("explicit sendTicket retry during unsettled runFailure runs only after failure settles; stale old queue not started", async (t) => {
  let staleQueueRuns = 0;
  const f = await openTestProject({
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses((ctx: TranscriptContext) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (!isWorkerCtx(ctx)) return reply("Router noted.");
      if (text.endsWith("Fail then retry.")) {
        return reply("", { stopReason: "error", errorMessage: "retryable failure" });
      }
      if (text.includes("STALE_OLD_QUEUE_TEXT")) {
        staleQueueRuns++;
        return reply("STALE_SHOULD_NOT_RUN");
      }
      if (text.includes("EXPLICIT_RETRY_MARKER")) return reply("EXPLICIT_RETRY_REPLY");
      return reply("Fallback.");
    }, 40),
  });
  t.after(() => f.close());
  const p = f.project;

  const window = watchFailureWindow(p.harness);
  const a = await startTicket(p, { title: "FailRetry", prompt: "Fail then retry." });
  await window.reached;
  window.detach();

  const originalSnapshot = p.harness.snapshot.bind(p.harness);
  const holdSnapshots = Promise.withResolvers<void>();
  let gateActive = true;
  p.harness.snapshot = ((...args: Parameters<typeof originalSnapshot>) => {
    if (gateActive && (args[0] as unknown) === WorkerRunDoc) {
      return holdSnapshots.promise.then(() => originalSnapshot(...args));
    }
    return originalSnapshot(...args);
  }) as typeof p.harness.snapshot;

  try {
    await p.harness.commit(async (tx) => {
      const state = await tx.doc(WorkerRunDoc, workerConversationId(a.workerId));
      state.queue = { seq: 999, inputs: [{ text: "STALE_OLD_QUEUE_TEXT" }] };
    }, BACKGROUND_CONTEXT);

    await routerSendTicket(
      p,
      a.id,
      { kind: "send", workerId: a.workerId },
      "EXPLICIT_RETRY_MARKER please recover",
    );
    const queuedCountBeforeSettle = await p.harness.commit(
      async (tx) =>
        (await tx.doc(WorkerRunDoc, workerConversationId(a.workerId))).queue?.inputs.length,
      BACKGROUND_CONTEXT,
    );
    assert.equal(queuedCountBeforeSettle, 2, "explicit retry queued before failure settle");

    gateActive = false;
    holdSnapshots.resolve();
    p.harness.snapshot = originalSnapshot;

    await waitFor(
      async () => (await p.tickets.result(a.id, a.workerId)).text === "EXPLICIT_RETRY_REPLY",
      "explicit retry reply after failure settle",
    );
    await waitFor(() => isProjectQuiet(p), "quiet after explicit retry");

    const { events } = await p.tickets.events(a.id);
    const failedEndIdx = events.findIndex(
      (e) => e.type === "run.ended" && e.data.outcome === "failed",
    );
    const startedIdx = events.findIndex((e, idx) => idx > failedEndIdx && e.type === "run.started");
    const repliedEndIdx = events.findIndex(
      (e, idx) => idx > failedEndIdx && e.type === "run.ended" && e.data.outcome === "replied",
    );
    assert.ok(failedEndIdx >= 0, "failure run.ended recorded");
    assert.ok(startedIdx > failedEndIdx, "retry run started only after failure run.ended");
    assert.ok(repliedEndIdx > startedIdx, "retry replied after starting");
    assert.equal(
      events.filter((e) => e.type === "run.ended" && e.data.outcome === "failed").length,
      1,
    );
    assert.equal(staleQueueRuns, 0, "pre-failure stale queue item was not started");
    const { items: workerEntries } = await p.tickets.entries(
      a.id,
      a.workerId,
      { order: "ascending" },
      150,
    );
    assert.equal(
      workerEntries.some(
        (entry) =>
          entry.kind !== TASK_NOTIFICATION_ENTRY_KIND &&
          (entry.model ?? []).some(
            (m) => m.role === "user" && messageText(m).includes("STALE_OLD_QUEUE_TEXT"),
          ),
      ),
      false,
      "stale queue item never entered model context",
    );

    const { items: rootItems } = await p.root.entries(
      { order: "ascending" },
      300,
      undefined,
      BACKGROUND_CONTEXT,
    );
    const notices = rootItems.flatMap((entry) => {
      const data = parseNoticeData(entry.data);
      return data?.type === "worker_replies"
        ? data.replies.filter((r) => r.workerId === a.workerId)
        : [];
    });
    assert.equal(notices.filter((n) => n.status === "failed").length, 1);
    assert.equal(
      notices.filter((n) => n.status === "replied" && n.body.includes("EXPLICIT_RETRY_REPLY"))
        .length,
      1,
    );
  } finally {
    gateActive = false;
    holdSnapshots.resolve();
    p.harness.snapshot = originalSnapshot;
  }
});

test("#admitQueued both transactions reject when runFailure is present, including race between date-anchor and admit commits", async (t) => {
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  t.after(() => harness.close(BACKGROUND_CONTEXT).catch(() => undefined));

  const conversation = await harness.commit(
    (tx) => tx.createConversation({ ownership: { kind: "ownerless" } }),
    BACKGROUND_CONTEXT,
  );
  const workerId = WorkerId.from(conversation.id);
  const conversationId = workerConversationId(workerId);
  const ticketId = TicketId.from(1);

  const setupState = async (today?: string) =>
    harness.commit(async (tx) => {
      const doc = await tx.doc(TicketDoc, ticketId, null);
      doc.ticket = {
        id: ticketId,
        content: "# T",
        workers: [{ id: workerId, title: "W", cwd: "/tmp", activeTasks: 0, startedAt: 1 }],
        activeTasks: 0,
        failedTasks: 0,
        createdAt: 1,
        updatedAt: 1,
        revision: 1,
      };
      const state = await tx.doc(WorkerRunDoc, conversationId);
      state.queue = { seq: 1, inputs: [{ text: "queued explicit input" }] };
      delete state.runStartedAt;
      if (today === undefined) delete state.today;
      else state.today = today;
      const ticket = doc.ticket;
      await recordTicketRevision(tx, ticket, []);
    }, BACKGROUND_CONTEXT);

  await setupState();
  await harness.commit(async (tx) => {
    (await tx.doc(LiveDoc, conversationId)).runFailure = {
      taskId: 0 as TaskId,
      inputs: [],
      reason: "model_error",
      detail: "failure not yet settled",
    };
  }, BACKGROUND_CONTEXT);

  const scheduler = new RunScheduler(harness, {
    context: BACKGROUND_CONTEXT,
    stopTasks: async () => 0,
  });
  t.after(() => scheduler.close());

  scheduler.request();
  await scheduler.idle();
  const afterTx1Guard = await harness.snapshot(WorkerRunDoc, conversationId, BACKGROUND_CONTEXT);
  assert.equal(
    afterTx1Guard?.today,
    undefined,
    "date-anchor transaction skipped when runFailure present",
  );
  assert.ok(afterTx1Guard?.queue, "queue untouched by refused tx 1");
  assert.equal(
    (await harness.snapshot(LiveDoc, conversationId, BACKGROUND_CONTEXT))?.run,
    undefined,
  );

  scheduler.close();

  await harness.commit(async (tx) => {
    delete (await tx.doc(LiveDoc, conversationId)).runFailure;
    const state = await tx.doc(WorkerRunDoc, conversationId);
    state.queue = { seq: 2, inputs: [{ text: "queued explicit input 2" }] };
    delete state.today;
  }, BACKGROUND_CONTEXT);

  const originalCommit = harness.commit.bind(harness);
  let intercepted = 0;
  let injected = false;
  let tx2Ran = false;
  let tx2Result: unknown;
  const failureDetail = "TOCTOU failure between tx 1 and tx 2";

  harness.commit = ((fn: (tx: never) => unknown, ctx: typeof BACKGROUND_CONTEXT) => {
    intercepted++;
    const callIndex = intercepted;
    if (callIndex === 1) {
      return originalCommit(fn as never, ctx).then(async (value) => {
        await originalCommit(async (tx) => {
          (await tx.doc(LiveDoc, conversationId)).runFailure = {
            taskId: 0 as TaskId,
            inputs: [],
            reason: "model_error",
            detail: failureDetail,
          };
          injected = true;
        }, BACKGROUND_CONTEXT);
        return value;
      });
    }
    if (callIndex === 2) {
      return originalCommit(fn as never, ctx).then((value) => {
        tx2Ran = true;
        tx2Result = value;
        return value;
      });
    }
    return originalCommit(fn as never, ctx);
  }) as typeof harness.commit;

  const scheduler2 = new RunScheduler(harness, {
    context: BACKGROUND_CONTEXT,
    stopTasks: async () => 0,
  });
  try {
    scheduler2.request();
    await scheduler2.idle();
  } finally {
    harness.commit = originalCommit;
    scheduler2.close();
  }

  assert.equal(injected, true, "runFailure injected between tx 1 and tx 2 before tx 2 ran");
  assert.equal(tx2Ran, true, "tx 2 actually executed");
  assert.equal(tx2Result, false, "tx 2 returned false on seeing runFailure");
  const afterRace = await harness.snapshot(WorkerRunDoc, conversationId, BACKGROUND_CONTEXT);
  assert.ok(
    afterRace?.today !== undefined,
    "tx 1 completed date-anchor write before race injection",
  );
  assert.ok(afterRace?.queue, "tx 2 refusal preserved queue");
  assert.equal(afterRace?.queue?.inputs[0]?.text, "queued explicit input 2");
  assert.equal(afterRace?.runStartedAt, undefined, "tx 2 refusal did not set runStartedAt");
  const liveAfterRace = await harness.snapshot(LiveDoc, conversationId, BACKGROUND_CONTEXT);
  assert.equal(liveAfterRace?.run, undefined, "tx 2 refusal started no new run/admit");
  assert.equal(liveAfterRace?.runFailure?.detail, failureDetail);
});
