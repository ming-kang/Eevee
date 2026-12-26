import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  getSystemMessageText,
  fauxAssistantMessage as reply,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { durableTaskIdOf } from "@eevee/agent";
import { TASK_NOTIFICATION_ENTRY_KIND } from "@eevee/protocol";
import { AgentScheduleDoc } from "../src/docs.ts";
import { deliverTaskCompletionInTx } from "../src/task-events.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  startTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";

const nodeBin = JSON.stringify(process.execPath.replaceAll("\\", "/"));
const shortTaskCommand = (marker: string, ms: number) =>
  `${nodeBin} -e 'setTimeout(()=>{console.log("${marker}");},${ms})'`;
const longTaskCommand = (marker: string) =>
  `${nodeBin} -e 'console.log("${marker}"); setInterval(()=>{},1000)'`;

function isWorkerModelCall(context: TranscriptContext): boolean {
  const system = context.messages[0];
  return system?.role === "system" && getSystemMessageText(system).includes("Eevee Worker");
}

test("replied Worker keeps task ownership; idle Worker wakes via scheduler within concurrency limit and replies to Router", async () => {
  const taskCommand = shortTaskCommand("OWNERSHIP-TAIL-MARKER", 700);
  const bHeld = Promise.withResolvers<void>();
  let bEntered = false;
  let inFlightWorkers = 0;
  let maxConcurrentWorkers = 0;
  let sawMarkerInWorker = false;

  const brain = async (ctx: TranscriptContext) => {
    const workerCall = isWorkerModelCall(ctx);
    if (workerCall) {
      inFlightWorkers++;
      maxConcurrentWorkers = Math.max(maxConcurrentWorkers, inFlightWorkers);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    try {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (workerCall && text.endsWith("Run owned task.")) {
        return reply([call("bash", { command: taskCommand, async: true })], {
          stopReason: "toolUse",
        });
      }
      if (workerCall && last?.role === "toolResult" && text.includes("Submitted background task")) {
        return reply("Owner replied while task runs.");
      }
      if (workerCall && text.startsWith("Background task ")) {
        if (text.includes("OWNERSHIP-TAIL-MARKER")) sawMarkerInWorker = true;
        return reply("Owner got task output.");
      }
      if (workerCall && text.endsWith("Hold slot B.")) {
        bEntered = true;
        await bHeld.promise;
        return reply("B finished.");
      }
      if (!workerCall && text.startsWith("[Worker ") && text.includes("Owner got task output.")) {
        return reply("Router received owner result.");
      }
      return reply("Ack.");
    } finally {
      if (workerCall) inFlightWorkers--;
    }
  };

  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    responses: fauxResponses(brain, 80),
  });
  try {
    const p = f.project;
    const a = await startTicket(p, { title: "Owner", prompt: "Run owned task." });
    const owner = { kind: "worker" as const, ticketId: a.id, workerId: a.workerId };
    await waitFor(
      async () =>
        (await p.tickets.result(a.id, a.workerId)).text === "Owner replied while task runs.",
      "Owner initial reply settles while task still running",
    );
    const [active] = await p.backgroundTasks.list(owner, { status: "active" });
    assert.ok(active, "task still active after Worker reply");
    assert.equal("detached" in active, false, "record has no detached field");

    const b = await startTicket(p, { title: "SlotB", prompt: "Hold slot B." });
    await waitFor(() => bEntered, "B occupies the single worker slot");

    await p.harness.waitForTask(durableTaskIdOf(active.id), BACKGROUND_CONTEXT);
    await p.settled();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(
      sawMarkerInWorker,
      false,
      "task notification must wait for RunScheduler capacity instead of bypassing maxActiveWorkers",
    );
    const conversationId = workerConversationId(a.workerId);
    const queuedItems =
      (await p.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.items ?? [];
    assert.ok(
      queuedItems.some((item) => item.conversationId === conversationId),
      "idle creator task result in AgentScheduleDoc",
    );
    assert.equal(await (await p.tickets.get(a.id)).workers[0]?.activity, "queued");

    bHeld.resolve();
    await waitFor(
      async () => (await p.tickets.result(a.id, a.workerId)).text === "Owner got task output.",
      "idle owner wakes via RunScheduler after task end and replies",
    );
    await waitFor(
      async () =>
        JSON.stringify(
          await p.root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT),
        ).includes("Owner got task output."),
      "owner's new reply reaches Router via root admit",
    );
    assert.equal(sawMarkerInWorker, true, "owner saw task output tail");
    assert.ok(maxConcurrentWorkers <= 1, `maxConcurrentWorkers=${maxConcurrentWorkers} <= 1`);
    assert.equal((await p.tickets.get(a.id)).activeTasks, 0);
    assert.equal((await workerOf(p, b.id, b.workerId)).closedAt, undefined);
  } finally {
    bHeld.resolve();
    await f.close();
  }
});

test("task ending while Worker is running steers into same run before final answer", async () => {
  const slowBg = shortTaskCommand("RUNNING-BG-OUT", 250);
  const holdForeground = `${nodeBin} -e 'setTimeout(()=>{},1200)'`;
  let taskBeforeFinal = false;
  let holdIssued = false;

  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (!isWorkerModelCall(ctx)) return reply("Router noted.");
      const toolResults = ctx.messages.filter((m) => m.role === "toolResult");
      if (last?.role === "user" && text.endsWith("Start task then block.")) {
        return reply([call("bash", { command: slowBg, async: true })], {
          stopReason: "toolUse",
        });
      }
      if (
        last?.role === "toolResult" &&
        !holdIssued &&
        text.includes("Submitted background task")
      ) {
        holdIssued = true;
        return reply([call("bash", { command: holdForeground })], { stopReason: "toolUse" });
      }
      if (holdIssued && toolResults.length >= 2) {
        taskBeforeFinal = ctx.messages.some(
          (m) => m.role === "user" && messageText(m).includes("RUNNING-BG-OUT"),
        );
        return reply("SINGLE-RUN-WITH-BG-RESULT");
      }
      return reply("LATE-SEPARATE-BG-TURN");
    }, 60),
  });
  try {
    const p = f.project;
    const a = await startTicket(p, { title: "BusyTask", prompt: "Start task then block." });
    await waitFor(
      () => taskBeforeFinal || false,
      "task result steered before first final answer",
      10_000,
    );
    await waitFor(() => isProjectQuiet(p), "worker finished after steered task", 10_000);
    assert.equal(taskBeforeFinal, true, "task result steered into active run before final answer");
    const { items } = await p.agents.entries(
      { kind: "worker", ticketId: a.id, workerId: a.workerId },
      { order: "ascending" },
      100,
    );
    const taskNoticeIdx = items.findIndex((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND);
    const finalAnswerIdx = items.findIndex((entry) =>
      (entry.model ?? []).some(
        (m) => m.role === "assistant" && messageText(m).includes("SINGLE-RUN-WITH-BG-RESULT"),
      ),
    );
    assert.ok(
      taskNoticeIdx >= 0 && finalAnswerIdx > taskNoticeIdx,
      "task entry precedes final answer entry",
    );
    assert.ok(
      !items.some((entry) =>
        (entry.model ?? []).some(
          (m) => m.role === "assistant" && messageText(m).includes("LATE-SEPARATE-BG-TURN"),
        ),
      ),
      "no separate late task turn after final answer",
    );
    assert.equal(items.filter((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND).length, 1);
  } finally {
    await f.close();
  }
});

test("model tasks kill cancels without any completion notification to Worker or Router", async () => {
  const taskNotices = { count: 0 };
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("Background task ")) taskNotices.count++;
      if (text.endsWith("Model kills task.")) {
        return reply([call("bash", { command: longTaskCommand("MK"), async: true })], {
          stopReason: "toolUse",
        });
      }
      if (
        last?.role === "toolResult" &&
        last.toolName === "bash" &&
        text.includes("background task")
      ) {
        const idMatch = /task-\d+/.exec(text)?.[0];
        assert.ok(idMatch);
        return reply([call("tasks", { action: "kill", taskId: idMatch })], {
          stopReason: "toolUse",
        });
      }
      return reply("Model kill done.");
    }, 40),
  });
  try {
    const p = f.project;
    const a = await startTicket(p, { title: "ModelKill", prompt: "Model kills task." });
    await waitFor(
      async () => (await p.tickets.result(a.id, a.workerId)).text === "Model kill done.",
      "worker reply after model kill",
    );
    await p.harness.waitForIdle(BACKGROUND_CONTEXT);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const owner = { kind: "worker" as const, ticketId: a.id, workerId: a.workerId };
    const finished = await p.backgroundTasks.list(owner, { status: "finished" });
    assert.equal(finished[0]?.status, "cancelled");
    assert.equal(finished[0]?.cancelReason, "tool");
    assert.equal(taskNotices.count, 0, "model kill produced no task notification turn");
    const { items } = await p.agents.entries(
      { kind: "worker", ticketId: a.id, workerId: a.workerId },
      { order: "ascending" },
      100,
    );
    assert.equal(items.filter((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND).length, 0);
    assert.equal((await p.tickets.get(a.id)).activeTasks, 0);
  } finally {
    await f.close();
  }
});

test("user kill wakes its idle creator once; interrupted delivers one unknown-state recovery notice via scheduler", async () => {
  let ownerTurnsAfterKill = 0;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Start long service.")) {
        return reply([call("bash", { command: longTaskCommand("SVC"), async: true })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult" && last.toolName === "bash") {
        return reply("Service running, replying now.");
      }
      if (text.includes("cancelled by the user")) {
        ownerTurnsAfterKill++;
        return reply("Handled user kill on idle owner.");
      }
      if (text.includes("Outcome unknown")) {
        return reply("Recovery checked unknown task state.");
      }
      return reply("Router ack.");
    }, 60),
  });
  try {
    const p = f.project;
    const a = await startTicket(p, { title: "KillOwner", prompt: "Start long service." });
    const owner = { kind: "worker" as const, ticketId: a.id, workerId: a.workerId };
    await waitFor(
      async () =>
        (await p.tickets.result(a.id, a.workerId)).text === "Service running, replying now.",
      "owner replied and idle",
    );
    const [task] = await p.backgroundTasks.list(owner, { status: "active" });
    assert.ok(task);
    const killedResult = await p.backgroundTasks.kill(owner, task.id);
    assert.equal(killedResult.status, "cancelled");
    assert.equal(killedResult.cancelReason, "user");
    await waitFor(
      () => ownerTurnsAfterKill === 1,
      "user kill steered into idle creator and ran one turn",
    );
    await waitFor(() => isProjectQuiet(p), "quiet after user kill turn");
    assert.equal((await workerOf(p, a.id, a.workerId)).activity, "idle");
    const { items: entriesAfterKill } = await p.agents.entries(
      { kind: "worker", ticketId: a.id, workerId: a.workerId },
      { order: "ascending" },
      100,
    );
    const killEntries = entriesAfterKill.filter(
      (entry) =>
        entry.kind === TASK_NOTIFICATION_ENTRY_KIND &&
        JSON.stringify(entry.data).includes("cancelled"),
    );
    assert.equal(
      killEntries.length,
      1,
      "user kill cancellation entry written once into creator context",
    );

    const conversationId = workerConversationId(a.workerId);
    const conversation = await p.harness.conversation(conversationId, BACKGROUND_CONTEXT);
    assert.ok(conversation);
    const interruptedContent =
      "Background task task-99: Eevee restarted and lost this task's execution handle. Outcome unknown — the process may still be running. Check logs/state before re-running.";
    await p.harness.commit(
      (tx) =>
        deliverTaskCompletionInTx(tx, conversation, {
          conversationId,
          content: interruptedContent,
          requestId: "eevee.task.done:test-interrupted",
          data: { taskId: task.id, command: longTaskCommand("SVC"), status: "interrupted" },
        }),
      BACKGROUND_CONTEXT,
    );
    await waitFor(
      async () =>
        (await p.tickets.result(a.id, a.workerId)).text === "Recovery checked unknown task state.",
      "interrupted recovery notice scheduled and replied by owner",
    );
    await p.settled();
    const live = await p.harness.snapshot(LiveDoc, conversationId, BACKGROUND_CONTEXT);
    assert.equal(live?.run, undefined);
    const { items: finalEntries } = await p.agents.entries(
      { kind: "worker", ticketId: a.id, workerId: a.workerId },
      { order: "ascending" },
      150,
    );
    const interruptedEntries = finalEntries.filter(
      (entry) =>
        entry.kind === TASK_NOTIFICATION_ENTRY_KIND &&
        JSON.stringify(entry.data).includes("interrupted"),
    );
    assert.equal(interruptedEntries.length, 1, "interrupted recovery delivered exactly once");
    await waitFor(() => isProjectQuiet(p), "project quiet after interrupted recovery");
  } finally {
    await f.close();
  }
});
