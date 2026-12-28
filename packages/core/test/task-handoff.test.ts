import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import {
  BACKGROUND_SHELL_TASK_NAME,
  getConversationTask,
  isOwnedBackgroundShellTask,
  pendingTasksInTx,
  runningTasksNote,
} from "@eevee/agent";
import {
  BackgroundTaskId,
  parseCompaction,
  TASK_NOTIFICATION_ENTRY_KIND,
  type TaskNotification,
} from "@eevee/protocol";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  compactTicketWorker,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

const nodeBin = JSON.stringify(process.execPath.replaceAll("\\", "/"));

test("short synchronous bash stays attached and never enters async listings or counts", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Run short sync.")) {
        return reply([call("bash", { command: `${nodeBin} -e 'console.log("SYNC-ONLY-42")'` })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult" && last.toolName === "bash") return reply("Sync done.");
      return reply("Noted.");
    }, 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "SyncOnly", prompt: "Run short sync." });
  const owner = { kind: "worker" as const, ticketId: a.id, workerId: a.workerId };
  await waitFor(
    async () =>
      (await p.tickets.result(a.id, a.workerId)).text === "Sync done." && (await isProjectQuiet(p)),
    "Worker finished synchronous command",
    15_000,
  );

  const { items } = await p.agents.entries(
    { kind: "worker", ticketId: a.id, workerId: a.workerId },
    { order: "ascending" },
    100,
  );
  const bashResult = items
    .flatMap((entry) => entry.model ?? [])
    .find((message) => message.role === "toolResult" && message.toolName === "bash");
  assert.ok(bashResult && messageText(bashResult).includes("SYNC-ONLY-42"));
  assert.doesNotMatch(messageText(bashResult), /Submitted background task/);
  assert.deepEqual(await p.backgroundTasks.list(owner), []);
  const ticket = await p.tickets.get(a.id);
  assert.equal(ticket.activeTasks, 0);
  assert.equal(ticket.failedTasks, 0);

  const convId = workerConversationId(a.workerId);
  assert.equal(await runningTasksNote(p.harness, convId, BACKGROUND_CONTEXT), undefined);
  const shellIds = await p.harness.commit(async (tx) => {
    const page = await tx.scanTasks(
      { conversationId: convId, kind: BACKGROUND_SHELL_TASK_NAME },
      20,
    );
    return page.items.map((task) => ({
      id: BackgroundTaskId.from(task.id),
      visible: isOwnedBackgroundShellTask(task, convId, task.id),
    }));
  }, BACKGROUND_CONTEXT);
  assert.ok(shellIds.length >= 1, "attached command ran as an underlying Shell Pi task");
  for (const item of shellIds) {
    assert.equal(item.visible, false);
    assert.equal(
      await getConversationTask(p.harness, convId, item.id, BACKGROUND_CONTEXT),
      undefined,
    );
  }
});

test("attached long command is invisible until handoff then visible with same id and close refusal", async (t) => {
  let resumed = "";
  const serviceCmd = `${nodeBin} -e 'console.log("svc-up"); setInterval(()=>{},1000)'`;
  const f = await openTestProject({
    config: { limits: { backgroundAfterMs: 120_000 } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Start attached service.")) {
        return reply([call("bash", { command: serviceCmd })], { stopReason: "toolUse" });
      }
      if (text.startsWith("<compaction-request>")) return reply("Service started.");
      if (last?.role === "user" && text.includes("cancelled by the user")) {
        resumed = ctx.messages.map(messageText).find((m) => m.includes("Service started.")) ?? "";
        return reply("Handled attached kill.");
      }
      if (last?.role === "toolResult" && last.toolName === "bash") {
        return reply("Attached service handled.");
      }
      return reply("Noted.");
    }, 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "Attached", prompt: "Start attached service." });
  const convId = workerConversationId(a.workerId);
  const owner = { kind: "worker" as const, ticketId: a.id, workerId: a.workerId };

  await waitFor(async () => {
    const live = await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
    return (
      live?.run !== undefined &&
      live.tools?.some((slot) => slot.name === "bash" && slot.status === "running") === true
    );
  }, "attached command running inside Worker turn");

  const taskId = await p.harness.commit(async (tx) => {
    const page = await tx.scanTasks(
      { conversationId: convId, kind: BACKGROUND_SHELL_TASK_NAME },
      20,
    );
    const task = page.items.find((item) => item.state.status !== "terminal");
    assert.ok(task);
    return BackgroundTaskId.from(task.id);
  }, BACKGROUND_CONTEXT);

  assert.deepEqual(await p.backgroundTasks.list(owner, { status: "active" }), []);
  assert.equal((await p.tickets.get(a.id)).activeTasks, 0);
  assert.equal(await runningTasksNote(p.harness, convId, BACKGROUND_CONTEXT), undefined);
  const pendingBefore = await p.harness.commit(
    (tx) => pendingTasksInTx(tx, convId),
    BACKGROUND_CONTEXT,
  );
  assert.deepEqual(pendingBefore, []);
  await assert.rejects(p.backgroundTasks.read(owner, taskId), { code: "task_not_found" });
  await assert.rejects(p.backgroundTasks.kill(owner, taskId), { code: "task_not_found" });

  const handed = await p.backgroundTasks.handoff(owner, taskId);
  assert.equal(handed.id, taskId, "handoff preserves task identity");

  await waitFor(async () => {
    const listed = await p.backgroundTasks.list(owner, { status: "active" });
    return (
      listed.length === 1 &&
      listed[0]?.id === taskId &&
      (await p.tickets.get(a.id)).activeTasks === 1
    );
  }, "handed-off task visible in async listings and counts");
  assert.ok((await runningTasksNote(p.harness, convId, BACKGROUND_CONTEXT))?.includes(taskId));
  const pendingAfter = await p.harness.commit(
    (tx) => pendingTasksInTx(tx, convId),
    BACKGROUND_CONTEXT,
  );
  assert.equal(pendingAfter.length, 1);
  assert.equal(
    (await getConversationTask(p.harness, convId, taskId, BACKGROUND_CONTEXT))?.id,
    taskId,
  );

  const refused = await p.tickets.closeWorker(a.id, a.workerId);
  assert.equal(refused.closed, false);
  if (!refused.closed) assert.equal(refused.reason, "background_tasks_active");
  assert.equal((await p.tickets.get(a.id)).workers[0]?.closedAt, undefined);

  await assert.rejects(p.backgroundTasks.handoff({ kind: "router" }, taskId), {
    code: "task_not_found",
  });
  await assert.rejects(p.backgroundTasks.handoff(owner, BackgroundTaskId.from(99_999_999)), {
    code: "task_not_found",
  });

  await waitFor(
    async () => (await p.tickets.result(a.id, a.workerId)).text === "Attached service handled.",
    "Worker finished the handoff turn",
  );
  assert.equal(await compactTicketWorker(p, a.workerId), true);
  const killed = await p.backgroundTasks.kill(owner, taskId);
  assert.equal(killed.status, "cancelled");
  await waitFor(
    async () =>
      (await p.tickets.result(a.id, a.workerId)).text === "Handled attached kill." &&
      (await isProjectQuiet(p)),
    "Worker handled user kill of handed-off task",
    15_000,
  );
  const running = parseCompaction(resumed).sections.find(
    (section) => section.kind === "background-tasks",
  );
  assert.ok(running);
  assert.ok(running.text.includes(taskId));
  assert.match(running.text, /do not restart/);

  const stillVisible = await getConversationTask(p.harness, convId, taskId, BACKGROUND_CONTEXT);
  assert.equal(stillVisible?.id, taskId, "visibility persists after terminal");
  assert.equal(stillVisible?.status, "cancelled");
  const finishedList = await p.backgroundTasks.list(owner, { status: "finished" });
  assert.deepEqual(
    finishedList.map((record) => record.id),
    [taskId],
  );
  assert.equal((await p.tickets.get(a.id)).activeTasks, 0);

  await assert.rejects(p.backgroundTasks.handoff(owner, taskId), { code: "task_not_running" });
  const { items } = await p.agents.entries(
    { kind: "worker", ticketId: a.id, workerId: a.workerId },
    { order: "ascending" },
    200,
  );
  const killNotices = items.filter(
    (entry) =>
      entry.kind === TASK_NOTIFICATION_ENTRY_KIND &&
      (entry.data as TaskNotification | undefined)?.taskId === taskId,
  );
  assert.equal(killNotices.length, 1, "user kill of handed-off task notified once");
});

test("long synchronous command hands off after backgroundAfterMs and reports completion", async (t) => {
  const slowCmd = `${nodeBin} -e 'setTimeout(()=>{console.log("TIMED-HANDOFF-OUT");},1200)'`;
  const f = await openTestProject({
    config: { limits: { backgroundAfterMs: 250 } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Run timed command.")) {
        return reply([call("bash", { command: slowCmd })], { stopReason: "toolUse" });
      }
      if (text.startsWith("Background task ")) return reply("Timed handoff handled.");
      if (last?.role === "toolResult" && last.toolName === "bash") {
        return reply("Timed handoff acknowledged.");
      }
      return reply("Noted.");
    }, 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "Timed", prompt: "Run timed command." });
  const owner = { kind: "worker" as const, ticketId: a.id, workerId: a.workerId };

  await waitFor(
    async () => (await p.backgroundTasks.list(owner, { status: "active" })).length === 1,
    "timed handoff produced a visible active background task",
    15_000,
  );
  const [task] = await p.backgroundTasks.list(owner, { status: "active" });
  assert.ok(task);
  assert.equal((await p.tickets.get(a.id)).activeTasks, 1);

  await waitFor(
    async () => {
      const record = await getConversationTask(
        p.harness,
        workerConversationId(a.workerId),
        task.id,
        BACKGROUND_CONTEXT,
      );
      return record?.status === "completed";
    },
    "timed handoff task completed",
    15_000,
  );
  await waitFor(
    async () => (await p.tickets.get(a.id)).activeTasks === 0 && (await isProjectQuiet(p)),
    "counts settled after timed handoff completion",
  );
  assert.equal((await p.tickets.get(a.id)).failedTasks, 0);
  const { output } = await p.backgroundTasks.read(owner, task.id, { mode: "tail", bytes: 4096 });
  assert.match(output.text, /TIMED-HANDOFF-OUT/);
  assert.equal(
    (
      await getConversationTask(
        p.harness,
        workerConversationId(a.workerId),
        task.id,
        BACKGROUND_CONTEXT,
      )
    )?.id,
    task.id,
  );
});
