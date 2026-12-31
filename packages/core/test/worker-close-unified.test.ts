import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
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
import { listConversationTasks } from "@eevee/agent";
import { BackgroundTaskId, TASK_NOTIFICATION_ENTRY_KIND } from "@eevee/protocol";
import { AgentScheduleDoc, WorkerRunDoc } from "../src/docs.ts";
import type { ProjectHandle } from "../src/project.ts";
import { deliverTaskCompletionInTx } from "../src/task-events.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  startTicket,
  userCloseTicket,
  userDeleteTicket,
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
  return (await listConversationTasks(harness, conversationId, BACKGROUND_CONTEXT)).map(
    (record) => record.status,
  );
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
  const f = await openTestProject({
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
  });
  const p = f.project;
  const a = await startTicket(p, { title: "A", prompt: "initial" });
  const b = await routerSendTicket(
    p,
    a.id,
    { kind: "start", profile: "Balanced", title: "B" },
    "initial b",
  );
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
    const { items } = await p.agents.entries(
      { kind: "worker", ticketId: a.id, workerId: wid },
      { order: "ascending" },
      100,
    );
    assert.equal(
      items.some((entry) =>
        entry.model?.some((m) => m.role === "assistant" && messageText(m).includes("Late reply")),
      ),
      false,
    );
  }
});

test("normal close clears Inbox keep inputs from a running Worker without revival after restart", async (t) => {
  let workerCallsAfterClose = 0;
  let closed = false;
  let entered = false;
  const hold = Promise.withResolvers<void>();
  const f = await openTestProject({
    responses: fauxResponses((ctx, options) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (closed) workerCallsAfterClose++;
      if (last?.role === "user" && text.includes("hold-keep-input")) {
        entered = true;
        return new Promise((resolve) => {
          const finish = () => resolve(reply("Late continuation must not run."));
          const signal = options?.signal;
          if (signal?.aborted) return finish();
          signal?.addEventListener("abort", finish, { once: true });
          hold.promise.then(finish);
        });
      }
      return reply("Initial reply.");
    }, 30),
  });
  t.after(async () => {
    hold.resolve();
    await f.close();
  });
  const p = f.project;
  const a = await startTicket(p, { title: "KeepInputs", prompt: "hold-keep-input" });
  const convId = workerConversationId(a.workerId);
  await waitFor(() => entered, "Worker model held");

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
  hold.resolve();

  await waitFor(async () => {
    const state = await p.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT);
    const live = await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
    const inbox = await p.harness.snapshot(InboxDoc, convId, BACKGROUND_CONTEXT);
    return (
      state?.stopping === undefined && live?.run === undefined && (inbox?.items.length ?? 0) === 0
    );
  }, "keep inputs removed and run stopped");

  const reopened = await f.restart();
  await reopened.settled();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(workerCallsAfterClose, 0, "no model call after close despite keep input");
  assert.equal(
    (await reopened.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT))?.run,
    undefined,
  );
});

test("normal close during a foreground command stops it without another model turn after restart", async (t) => {
  let workerCalls = 0;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      workerCalls++;
      return workerCalls === 1
        ? reply(
            [
              call("bash", {
                command: `${nodeBin} -e 'require("fs").writeFileSync("pid.txt", process.pid + "\\n"); setInterval(()=>{},1000)'`,
              }),
            ],
            { stopReason: "toolUse" },
          )
        : reply("Late continuation must not run.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "Foreground", prompt: "Run it." });
  let pid = 0;
  await waitFor(async () => {
    const text = await readFile(join(f.workDir, "pid.txt"), "utf8").catch(() => "");
    if (text.endsWith("\n")) pid = Number(text);
    return pid > 0;
  }, "foreground command running");
  assert.equal((await workerOf(p, a.id, a.workerId)).activity, "running");

  const result = await p.router.work.closeWorker(a.workerId, "router", BACKGROUND_CONTEXT);
  assert.equal(result.closed, true);
  await waitForTicketWorkerCleanup(p, result.ticket);
  await waitFor(() => !isProcessAlive(pid), "foreground process stopped");

  const reopened = await f.restart();
  await reopened.settled();
  await reopened.harness.waitForIdle(BACKGROUND_CONTEXT);
  const live = await reopened.harness.snapshot(
    LiveDoc,
    workerConversationId(a.workerId),
    BACKGROUND_CONTEXT,
  );
  assert.equal(live?.run, undefined);
  assert.equal(workerCalls, 1);
  assert.equal((await workerOf(reopened, a.id, a.workerId)).activity, "closed");
});

test("stopTasks:true via user and router paths stops running and queued tasks, cancels cleanly, and is idempotent", async (t) => {
  const hold = Promise.withResolvers<void>();
  let modelHeld = false;
  const f = await openTestProject({
    project: { tasks: { maxActivePerConversation: 1 } },
    responses: fauxResponses((ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("two tasks") || text.endsWith("two tasks b")) {
        return reply([call("bash", { command: serviceCmd("svc-one"), async: true })], {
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
                async: true,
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
  const ownerA = { kind: "worker" as const, ticketId: a.id, workerId: a.workerId };
  await waitFor(async () => {
    const active = await p.backgroundTasks.list(ownerA, { status: "active" });
    return active.length === 2 && active.some((task) => task.status === "queued");
  }, "one running and one queued background task on A");

  const bSent = await routerSendTicket(
    p,
    a.id,
    { kind: "start", profile: "Balanced", title: "ForcedB" },
    "two tasks b",
  );
  const bId = bSent.workerId;
  const ownerB = { kind: "worker" as const, ticketId: a.id, workerId: bId };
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
    (await p.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.items.filter(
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
    return states.every((s) => s?.stopping === undefined);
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
    const { items } = await p.agents.entries(
      { kind: "worker", ticketId: a.id, workerId: wid },
      { order: "ascending" },
      200,
    );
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
  await userCloseTicket(p, a.id);
  assert.equal(await userDeleteTicket(p, a.id), a.id);
});

test("deleteTicket refuses while Worker cleanup marker is set and Ticket close seals idle Workers", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => reply("Ready."), 10),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "DelA", prompt: "go" });
  await waitFor(async () => (await workerOf(p, a.id, a.workerId)).reply !== undefined, "A replied");
  const b = await routerSendTicket(
    p,
    a.id,
    { kind: "start", profile: "Balanced", title: "DelB" },
    "go b",
  );
  await waitFor(async () => (await workerOf(p, a.id, b.workerId)).reply !== undefined, "B replied");
  await waitFor(() => isProjectQuiet(p), "both Workers and notices settled");

  const closedTicket = await userCloseTicket(p, a.id);
  assert.ok(closedTicket.closedAt !== undefined);
  assert.ok(closedTicket.workers.every((worker) => worker.closedAt !== undefined));
  assert.ok(closedTicket.workers.every((worker) => worker.activity === "closed"));
  await waitForTicketWorkerCleanup(p, closedTicket);

  const convA = workerConversationId(a.workerId);
  await p.harness.commit(async (tx) => {
    (await tx.doc(WorkerRunDoc, convA)).stopping = true;
  }, BACKGROUND_CONTEXT);
  await assert.rejects(userDeleteTicket(p, a.id), (error: unknown) => {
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
    (
      await p.agents.entries(
        { kind: "worker", ticketId: a.id, workerId: a.workerId },
        { order: "ascending" },
        50,
      )
    ).items.length > 0,
  );
  assert.equal(await userDeleteTicket(p, a.id), a.id);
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
              async: true,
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
  const owner = { kind: "worker" as const, ticketId: a.id, workerId: a.workerId };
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
  const { items } = await reopened.agents.entries(
    { kind: "worker", ticketId: a.id, workerId: a.workerId },
    { order: "ascending" },
    200,
  );
  const notices = items.filter((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND);
  assert.equal(notices.length, 1);
  assert.match(JSON.stringify(notices[0]?.data), /"cancelReason":"shutdown"/);
  assert.equal((await reopened.tickets.get(a.id)).activeTasks, 0);
});

test("normal close with active tasks on an idle Worker is refused untouched, then closes once tasks stop", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.endsWith("svc then idle")) {
        return reply([call("bash", { command: serviceCmd("idle-svc"), async: true })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult" && last.toolName === "bash") {
        return reply("Service is running.");
      }
      return reply("Handled task update.");
    }, 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "IdleBusy", prompt: "svc then idle" });
  const convId = workerConversationId(a.workerId);
  const owner = { kind: "worker" as const, ticketId: a.id, workerId: a.workerId };
  await waitFor(
    async () =>
      (await workerOf(p, a.id, a.workerId)).activity === "idle" &&
      (await taskStatuses(p.harness, convId))[0] === "running",
    "Worker idle with running service",
  );

  const refused = await p.router.work.closeWorker(a.workerId, "router", BACKGROUND_CONTEXT);
  assert.equal(refused.closed, false);
  assert.equal(refused.reason, "background_tasks_active");
  assert.equal(refused.tasks?.length, 1);
  assert.equal((await workerOf(p, a.id, a.workerId)).closedAt, undefined);
  assert.equal(
    (await p.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT))?.stopping,
    undefined,
  );
  assert.deepEqual(await taskStatuses(p.harness, convId), ["running"]);

  const active = await p.backgroundTasks.list(owner, { status: "active" });
  const firstTask = active[0];
  assert.ok(firstTask);
  await p.backgroundTasks.kill(owner, firstTask.id);
  await waitFor(
    async () => (await p.backgroundTasks.list(owner, { status: "active" })).length === 0,
    "active service stopped",
  );

  const closed = await p.router.work.closeWorker(a.workerId, "router", BACKGROUND_CONTEXT);
  assert.equal(closed.closed, true);
  await waitFor(async () => {
    const state = await p.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT);
    const live = await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
    return state?.stopping === undefined && live?.run === undefined;
  }, "cleanup finished after background task stopped");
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
  const closedConversation = await p.harness.conversation(closedConvId, BACKGROUND_CONTEXT);
  assert.ok(closedConversation);

  for (let i = 0; i < 3; i++) {
    await p.harness.commit(async (tx) => {
      await deliverTaskCompletionInTx(tx, closedConversation, {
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
  const closedQueue = (await p.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.items ?? [];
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
    const { items } = await p.agents.entries(
      { kind: "worker", ticketId: openTicket.id, workerId: openTicket.workerId },
      { order: "ascending" },
      100,
    );
    return items.filter((e) => e.kind === TASK_NOTIFICATION_ENTRY_KIND).length >= 3;
  }, "open Worker received interrupted notifications");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(closedWorkerCalls, beforeClosedCalls);
});
