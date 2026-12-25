import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  getSystemMessageText,
  fauxAssistantMessage as reply,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  type ConversationId,
  InboxDoc,
  LiveDoc,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { TaskManager, TaskRecordDoc, TasksBoardDoc } from "@eevee/agent";
import { BackgroundTaskId, TASK_NOTIFICATION_ENTRY_KIND } from "@eevee/protocol";
import { WorkerRunDoc, WorkerWakeQueueDoc } from "../src/docs.ts";
import type { ProjectHandle } from "../src/project.ts";
import { deliverTaskCompletionInTx } from "../src/task-events.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { pendingQuestionOf } from "../src/views.ts";
import {
  fauxResponses,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  startTicket,
  waitFor,
  waitForTicketWorkerCleanup,
  workerOf,
} from "./project-fixture.ts";

const nodeBin = JSON.stringify(process.execPath.replaceAll("\\", "/"));
const serviceCmd = (label: string) =>
  `${nodeBin} -e 'console.log("${label}"); setInterval(()=>{},1000)'`;

function isWorkerCall(ctx: TranscriptContext): boolean {
  const system = ctx.messages[0];
  return system?.role === "system" && getSystemMessageText(system).includes("Eevee Worker");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function taskStatuses(
  harness: ProjectHandle["harness"],
  conversationId: ConversationId,
): Promise<string[]> {
  const board = await harness.snapshot(TasksBoardDoc, conversationId, BACKGROUND_CONTEXT);
  const out: string[] = [];
  for (const id of board?.order ?? []) {
    const doc = await harness.snapshot(TaskRecordDoc, conversationId, id, BACKGROUND_CONTEXT);
    if (doc) out.push(doc.status);
  }
  return out;
}

function cleanupTaskCount(harness: ProjectHandle["harness"]): Promise<number> {
  return harness.commit(async (tx) => {
    const page = await tx.scanTasks({ kind: "eevee.worker-cleanup" }, 100, undefined);
    return page.items.length;
  }, BACKGROUND_CONTEXT);
}

test("normal close on running model turns succeeds immediately via router and user paths and durable cleanup settles run", async (t) => {
  const hold = Promise.withResolvers<void>();
  const entered = new Set<string>();
  const taskManager = new TaskManager();
  const f = await openTestProject({
    project: { taskManager },
    responses: fauxResponses((ctx, options) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.includes("hold-")) {
        entered.add(text.trim());
        return new Promise((resolve) => {
          const finish = () => resolve(reply("Late reply that must not be published."));
          const signal = options?.signal;
          if (signal?.aborted) return finish();
          signal?.addEventListener("abort", finish, { once: true });
          hold.promise.then(finish);
        });
      }
      return reply("Idle ready.");
    }, 30),
  });
  t.after(async () => {
    hold.resolve();
    await f.close();
    await taskManager.close(0);
  });
  const p = f.project;
  const a = await startTicket(p, { title: "A", prompt: "initial" });
  const b = await routerSendTicket(p, a.id, { kind: "start", title: "B" }, "initial b");
  const bId = b.workerId;
  await waitFor(async () => (await workerOf(p, a.id, a.workerId)).reply !== undefined, "A replied");
  await waitFor(async () => (await workerOf(p, a.id, bId)).reply !== undefined, "B replied");

  await routerSendTicket(p, a.id, { kind: "send", workerId: a.workerId }, "hold-a");
  await routerSendTicket(p, a.id, { kind: "send", workerId: bId }, "hold-b");
  await waitFor(() => entered.size === 2, "both model turns held");

  const closedByRouter = await p.router.work.closeWorker(a.workerId, "router", BACKGROUND_CONTEXT);
  assert.equal(closedByRouter.closed, true);
  assert.ok(closedByRouter.ticket.workers.find((w) => w.id === a.workerId)?.closedAt !== undefined);
  const closedByUser = await p.tickets.closeWorker(a.id, bId);
  assert.equal(closedByUser.closed, true);
  assert.ok(closedByUser.ticket.workers.find((w) => w.id === bId)?.closedAt !== undefined);

  for (const wid of [a.workerId, bId]) {
    assert.equal((await workerOf(p, a.id, wid)).activity, "closed");
  }
  const originalPendingWork = taskManager.hasPendingWork.bind(taskManager);
  taskManager.hasPendingWork = () => true;
  try {
    assert.equal(await p.needsRecovery(), true);
    assert.equal(await p.canEvict(), false, "pending durable cleanup prevents eviction");
  } finally {
    taskManager.hasPendingWork = originalPendingWork;
  }

  await waitFor(async () => {
    const states = await Promise.all(
      [a.workerId, bId].map((wid) =>
        p.harness.snapshot(WorkerRunDoc, workerConversationId(wid), BACKGROUND_CONTEXT),
      ),
    );
    return states.every((s) => s?.stopping === undefined);
  }, "cleanup cleared stopping markers");

  for (const wid of [a.workerId, bId]) {
    const convId = workerConversationId(wid);
    assert.equal((await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT))?.run, undefined);
    const { items } = await p.tickets.entries(a.id, wid, { order: "ascending" }, 100);
    assert.equal(
      items.some((entry) =>
        entry.model?.some((m) => m.role === "assistant" && messageText(m).includes("Late reply")),
      ),
      false,
    );
  }
});

test("normal close aborts ask_router wait and clears question and Inbox keep inputs without revival after restart", async (t) => {
  let workerCallsAfterClose = 0;
  let closed = false;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (closed) workerCallsAfterClose++;
      if (last?.role === "user" && text.includes("ask-question")) {
        return reply([call("ask_router", { question: "Should I continue?" })], {
          stopReason: "toolUse",
        });
      }
      return reply("Unexpected continuation");
    }, 30),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "Ask", prompt: "ask-question" });
  const convId = workerConversationId(a.workerId);
  await waitFor(
    async () => (await workerOf(p, a.id, a.workerId)).activity === "waiting",
    "waiting",
  );
  assert.ok(pendingQuestionOf(await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT)));

  const conversation = await p.harness.conversation(convId, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  await conversation.submit(
    {
      type: "input",
      content: "KEEP-ME queued input",
      whenBusy: "followUp",
      onAbort: "keep",
      requestId: `test-keep-${Date.now()}`,
    },
    BACKGROUND_CONTEXT,
  );
  assert.equal((await p.harness.snapshot(InboxDoc, convId, BACKGROUND_CONTEXT))?.items.length, 1);

  const result = await p.tickets.closeWorker(a.id, a.workerId);
  assert.equal(result.closed, true);
  assert.ok(result.ticket.workers[0]?.closedAt !== undefined);
  closed = true;

  await waitFor(async () => {
    const state = await p.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT);
    const live = await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
    const inbox = await p.harness.snapshot(InboxDoc, convId, BACKGROUND_CONTEXT);
    return (
      state?.stopping === undefined &&
      pendingQuestionOf(live) === undefined &&
      live?.run === undefined &&
      (inbox?.items.length ?? 0) === 0
    );
  }, "question cleared, keep inputs removed and run stopped");

  const reopened = await f.restart();
  await reopened.settled();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(workerCallsAfterClose, 0, "no model call after close despite keep input");
  assert.equal(
    (await reopened.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT))?.run,
    undefined,
  );
});

test("stopTasks:true via user and router paths stops running and queued tasks, cancels cleanly, and is idempotent", async (t) => {
  const taskManager = new TaskManager({ maxActivePerConversation: 1 });
  t.after(() => taskManager.close(0));
  const hold = Promise.withResolvers<void>();
  let modelHeld = false;
  const f = await openTestProject({
    project: { taskManager },
    responses: fauxResponses((ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("two tasks") || text.endsWith("two tasks b")) {
        return reply([call("bash", { command: serviceCmd("svc-one"), background: true })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult" && last.toolName === "bash") {
        const bashResults = ctx.messages.filter(
          (m) => m.role === "toolResult" && m.toolName === "bash",
        ).length;
        if (bashResults === 1) {
          return reply(
            [
              call("bash", {
                command: `${nodeBin} -e 'setTimeout(()=>{},60000)'`,
                background: true,
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        return reply("Tasks dispatched.");
      }
      if (text.includes("hold-model")) {
        modelHeld = true;
        return hold.promise.then(() => reply("Must never publish"));
      }
      return reply("Ready.");
    }, 40),
  });
  t.after(async () => {
    hold.resolve();
    await f.close();
  });
  const p = f.project;
  const a = await startTicket(p, { title: "ForcedA", prompt: "two tasks" });
  const ownerA = { kind: "ticket" as const, ticketId: a.id, workerId: a.workerId };
  await waitFor(async () => {
    const active = await p.backgroundTasks.list(ownerA, { status: "active" });
    return active.length === 2 && active.some((task) => task.status === "queued");
  }, "one running and one queued background task on A");

  const bSent = await routerSendTicket(p, a.id, { kind: "start", title: "ForcedB" }, "two tasks b");
  const bId = bSent.workerId;
  const ownerB = { kind: "ticket" as const, ticketId: a.id, workerId: bId };
  await waitFor(async () => {
    const active = await p.backgroundTasks.list(ownerB, { status: "active" });
    return active.some((task) => task.status === "running");
  }, "B has running service");

  await routerSendTicket(p, a.id, { kind: "send", workerId: a.workerId }, "hold-model-a");
  await waitFor(() => modelHeld, "A model held");

  const userForced = await p.tickets.closeWorker(a.id, a.workerId, { stopTasks: true });
  assert.equal(userForced.closed, true);
  const routerForced = await p.router.work.closeWorker(bId, "router", BACKGROUND_CONTEXT, {
    stopTasks: true,
  });
  assert.equal(routerForced.closed, true);

  assert.deepEqual(
    (await p.harness.snapshot(WorkerWakeQueueDoc, BACKGROUND_CONTEXT))?.items.filter(
      (item) =>
        item.conversationId === workerConversationId(a.workerId) ||
        item.conversationId === workerConversationId(bId),
    ),
    [],
  );
  hold.resolve();

  await waitFor(async () => {
    const states = await Promise.all(
      [a.workerId, bId].map((wid) =>
        p.harness.snapshot(WorkerRunDoc, workerConversationId(wid), BACKGROUND_CONTEXT),
      ),
    );
    return states.every((s) => s?.stopping === undefined) && taskManager.activeCount() === 0;
  }, "both Workers cleaned by durable task");

  assert.deepEqual(
    (await p.harness.snapshot(InboxDoc, workerConversationId(a.workerId), BACKGROUND_CONTEXT))
      ?.items,
    [],
  );

  for (const [wid, owner] of [
    [a.workerId, ownerA],
    [bId, ownerB],
  ] as const) {
    const convId = workerConversationId(wid);
    assert.equal((await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT))?.run, undefined);
    const statuses = await taskStatuses(p.harness, convId);
    assert.ok(statuses.length >= 1);
    assert.ok(
      statuses.every((s) => s === "cancelled"),
      `statuses ${statuses}`,
    );
    const { items } = await p.tickets.entries(a.id, wid, { order: "ascending" }, 200);
    assert.equal(items.filter((e) => e.kind === TASK_NOTIFICATION_ENTRY_KIND).length, 0);
    const listed = await p.backgroundTasks.list(owner, { status: "finished" });
    assert.ok(listed.every((r) => r.status === "cancelled"));
  }

  const beforeAgain = await cleanupTaskCount(p.harness);
  const again = await p.tickets.closeWorker(a.id, a.workerId);
  assert.equal(again.closed, true);
  const afterAgain = await cleanupTaskCount(p.harness);
  assert.equal(beforeAgain, 2);
  assert.equal(afterAgain, beforeAgain, "idempotent close creates no second cleanup task");

  const cleanupConvs = await p.harness.commit(
    async (tx) =>
      (await tx.scanTasks({ kind: "eevee.worker-cleanup" }, 20, undefined)).items.map(
        (t) => t.conversationId,
      ),
    BACKGROUND_CONTEXT,
  );
  assert.deepEqual(cleanupConvs, [ROOT_CONVERSATION_ID, ROOT_CONVERSATION_ID]);
  await waitFor(async () => (await p.tickets.get(a.id)).activeTasks === 0, "activeTasks zero");
  await p.tickets.close(a.id);
  assert.equal(await p.tickets.delete(a.id), a.id);
});

test("deleteTicket refuses while Worker cleanup marker is set and Ticket close stays strict without partial close", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => reply("Ready."), 10),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "DelA", prompt: "go" });
  await waitFor(async () => (await workerOf(p, a.id, a.workerId)).reply !== undefined, "A replied");
  const b = await routerSendTicket(p, a.id, { kind: "start", title: "DelB" }, "go b");
  await waitFor(async () => (await workerOf(p, a.id, b.workerId)).reply !== undefined, "B replied");

  await assert.rejects(p.tickets.close(a.id), { code: "ticket_busy" });
  assert.equal((await p.tickets.get(a.id)).closedAt, undefined);

  await p.tickets.closeWorker(a.id, a.workerId);
  await p.tickets.closeWorker(a.id, b.workerId);
  await waitForTicketWorkerCleanup(p, await p.tickets.get(a.id));
  const closedTicket = await p.tickets.close(a.id);
  assert.ok(closedTicket.closedAt !== undefined);

  const convA = workerConversationId(a.workerId);
  await p.harness.commit(async (tx) => {
    (await tx.doc(WorkerRunDoc, convA)).stopping = true;
  }, BACKGROUND_CONTEXT);
  await assert.rejects(p.tickets.delete(a.id), (error: unknown) => {
    assert.ok(
      error && typeof error === "object" && "code" in error && error.code === "ticket_busy",
    );
    assert.ok("message" in error && /clean|background task/i.test(String(error.message)));
    return true;
  });

  await p.harness.commit(async (tx) => {
    delete (await tx.doc(WorkerRunDoc, convA)).stopping;
  }, BACKGROUND_CONTEXT);
  assert.ok(
    (await p.tickets.entries(a.id, a.workerId, { order: "ascending" }, 50)).items.length > 0,
  );
  assert.equal(await p.tickets.delete(a.id), a.id);
  const conversation = await p.harness.conversation(convA, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  assert.ok(
    (await conversation.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items
      .length > 0,
  );
});

test("normal project close cancels open background tasks, kills OS processes, and tells the creator once on reopen", async (t) => {
  let childPid: number | undefined;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.includes("cancelled because Eevee shut down")) return reply("Restart handled.");
      if (text.endsWith("start-long-service")) {
        const pidPath = `${f.dir.replaceAll("\\", "/")}/svc.pid`;
        return reply(
          [
            call("bash", {
              command: `${nodeBin} -e 'require("fs").writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); setInterval(()=>{},1000)'`,
              background: true,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      return reply("Service started and Worker open.");
    }, 30),
  });
  t.after(async () => {
    if (childPid && isProcessAlive(childPid)) {
      try {
        process.kill(childPid);
      } catch {}
    }
    await f.close();
  });
  const p = f.project;
  const a = await startTicket(p, { title: "Svc", prompt: "start-long-service" });
  const convId = workerConversationId(a.workerId);
  const owner = { kind: "ticket" as const, ticketId: a.id, workerId: a.workerId };
  const { readFile } = await import("node:fs/promises");
  await waitFor(async () => {
    const active = await p.backgroundTasks.list(owner, { status: "active" });
    const pidText = await readFile(`${f.dir}/svc.pid`, "utf8").catch(() => "");
    if (pidText) childPid = Number(pidText);
    return (
      Boolean(childPid) &&
      (await p.tickets.result(a.id, a.workerId)).text === "Service started and Worker open." &&
      active.length === 1 &&
      active[0]?.status === "running"
    );
  }, "service running and worker replied");
  assert.ok(childPid && isProcessAlive(childPid), `child process ${childPid} running before close`);
  const pid = childPid;

  await f.restart();

  const reopened = f.project;
  const statuses = await taskStatuses(reopened.harness, convId);
  assert.deepEqual(statuses, ["cancelled"]);
  await waitFor(() => !isProcessAlive(pid), "OS child process exited after normal close", 8000);
  await waitFor(
    async () => (await reopened.tickets.result(a.id, a.workerId)).text === "Restart handled.",
    "creator handles its cancelled task",
  );
  const { items } = await reopened.tickets.entries(a.id, a.workerId, { order: "ascending" }, 200);
  const notices = items.filter((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND);
  assert.equal(notices.length, 1);
  assert.match(JSON.stringify(notices[0]?.data), /"cancelReason":"shutdown"/);
  assert.equal((await reopened.tickets.get(a.id)).activeTasks, 0);
});

test("normal close with tasks during ask_router wait is refused untouched, then closes cleanly once tasks are gone", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("svc then ask")) {
        return reply([call("bash", { command: serviceCmd("ask-svc"), background: true })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult" && last.toolName === "bash") {
        return reply([call("ask_router", { question: "Continue while task runs?" })], {
          stopReason: "toolUse",
        });
      }
      return reply("Unexpected model turn after close");
    }, 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "AskBusy", prompt: "svc then ask" });
  const convId = workerConversationId(a.workerId);
  const owner = { kind: "ticket" as const, ticketId: a.id, workerId: a.workerId };
  await waitFor(
    async () => (await workerOf(p, a.id, a.workerId)).activity === "waiting",
    "waiting",
  );
  const questionBefore = pendingQuestionOf(
    await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT),
  );
  assert.ok(questionBefore);

  const refused = await p.router.work.closeWorker(a.workerId, "router", BACKGROUND_CONTEXT);
  assert.equal(refused.closed, false);
  assert.equal(refused.reason, "background_tasks_active");
  assert.equal(refused.tasks?.length, 1);
  assert.equal((await workerOf(p, a.id, a.workerId)).closedAt, undefined);
  const stateAfterRefusal = await p.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT);
  assert.equal(stateAfterRefusal?.stopping, undefined);
  assert.equal(
    pendingQuestionOf(await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT))?.taskId,
    questionBefore.taskId,
  );
  assert.deepEqual(await taskStatuses(p.harness, convId), ["running"]);

  const active = await p.backgroundTasks.list(owner, { status: "active" });
  const firstTask = active[0];
  assert.ok(firstTask);
  await p.backgroundTasks.kill(owner, firstTask.id);

  const closed = await p.router.work.closeWorker(a.workerId, "router", BACKGROUND_CONTEXT);
  assert.equal(closed.closed, true);
  await waitFor(async () => {
    const state = await p.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT);
    const live = await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
    return (
      state?.stopping === undefined &&
      pendingQuestionOf(live) === undefined &&
      live?.run === undefined
    );
  }, "cleanup cleared question and stopped ask_router without background refusal");
});

test("interrupted notices wake an open creator in bounded turns but are dropped for a closed Worker", async (t) => {
  let closedWorkerCalls = 0;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const allText = ctx.messages.map(messageText).join("\n");
      if (allText.includes("open-creator-seed")) return reply("Handled interrupted tasks.");
      closedWorkerCalls++;
      return reply("Closed worker should never run.");
    }, 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const openTicket = await startTicket(p, {
    title: "OpenCreator",
    content: "# Open\n",
    prompt: "open-creator-seed",
  });
  const closedTicket = await startTicket(p, {
    title: "ClosedCreator",
    content: "# Closed\n",
    prompt: "closed init",
  });
  await waitFor(
    async () => (await workerOf(p, openTicket.id, openTicket.workerId)).reply !== undefined,
    "open replied",
  );
  await waitFor(
    async () => (await workerOf(p, closedTicket.id, closedTicket.workerId)).reply !== undefined,
    "closed replied",
  );

  await p.tickets.closeWorker(closedTicket.id, closedTicket.workerId);
  await waitForTicketWorkerCleanup(p, closedTicket);
  const closedConvId = workerConversationId(closedTicket.workerId);
  const openConvId = workerConversationId(openTicket.workerId);
  const beforeClosedCalls = closedWorkerCalls;

  for (let i = 0; i < 3; i++) {
    await p.harness.commit(async (tx) => {
      await deliverTaskCompletionInTx(tx, p.root, {
        conversationId: closedConvId,
        content: `Background task ${i} interrupted`,
        data: { taskId: BackgroundTaskId.from(i + 1), command: "svc", status: "interrupted" },
        requestId: `test-closed-interrupted-${i}`,
      });
    }, BACKGROUND_CONTEXT);
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(
    closedWorkerCalls,
    beforeClosedCalls,
    "closed Worker never woke for interrupted notices",
  );
  assert.equal(
    (await p.harness.snapshot(LiveDoc, closedConvId, BACKGROUND_CONTEXT))?.run,
    undefined,
  );
  const closedQueue =
    (await p.harness.snapshot(WorkerWakeQueueDoc, BACKGROUND_CONTEXT))?.items ?? [];
  assert.equal(
    closedQueue.some((item) => item.conversationId === closedConvId),
    false,
  );

  const openConversation = await p.harness.conversation(openConvId, BACKGROUND_CONTEXT);
  assert.ok(openConversation);
  for (let i = 0; i < 3; i++) {
    await p.harness.commit(async (tx) => {
      await deliverTaskCompletionInTx(tx, openConversation, {
        conversationId: openConvId,
        content: `Background task ${i + 10} interrupted`,
        data: { taskId: BackgroundTaskId.from(i + 10), command: "svc", status: "interrupted" },
        requestId: `test-open-interrupted-${i}`,
      });
    }, BACKGROUND_CONTEXT);
  }
  await waitFor(async () => {
    const { items } = await p.tickets.entries(
      openTicket.id,
      openTicket.workerId,
      { order: "ascending" },
      100,
    );
    return items.filter((e) => e.kind === TASK_NOTIFICATION_ENTRY_KIND).length >= 3;
  }, "open Worker received interrupted notifications");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(closedWorkerCalls, beforeClosedCalls);
});
