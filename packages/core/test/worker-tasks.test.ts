import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { defineExtension, defineTask } from "@earendil-works/pi-durable";
import {
  BACKGROUND_SHELL_TASK_NAME,
  durableTaskIdOf,
  TaskManager,
  TaskRecordDoc,
  TasksBoardDoc,
} from "@eevee/agent";
import { BackgroundTaskId, ticketActivity, WorkerId } from "@eevee/protocol";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  routerUpdateTicket,
  saveReport,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("tool and compaction changes reach active Workers but leave finished Workers alone", async () => {
  const fixture = await openTestProject({
    responses: fauxResponses(() => reply("done")),
  });
  try {
    const p = fixture.project;
    const a = await startTicket(p, { title: "Worker A", prompt: "A1" });
    await waitFor(() => isProjectQuiet(p), "Worker A report");
    await saveReport(p, a.id, a.workerId);
    fixture.config.update((current) => ({
      ...current,
      limits: { ...current.limits, maxActiveWorkers: 0 },
    }));
    await p.configApplied();
    const b = await routerSendTicket(p, a.id, { kind: "start", title: "Worker B" }, "B2");
    const aConversation = await p.harness.conversation(
      workerConversationId(a.workerId),
      BACKGROUND_CONTEXT,
    );
    const bConversation = await p.harness.conversation(
      workerConversationId(b.workerId),
      BACKGROUND_CONTEXT,
    );
    assert.ok(aConversation !== undefined && bConversation !== undefined);
    const conversations = [aConversation, bConversation];
    const before = await Promise.all(
      conversations.map((conversation) => conversation.agent(BACKGROUND_CONTEXT)),
    );
    fixture.config.update((current) => ({
      ...current,
      limits: { ...current.limits, workerContextTokens: 10_000 },
      toolPolicy: { worker: { bash: false, powershell: true, grep: true } },
    }));
    await p.configApplied();
    const finished = await aConversation.agent(BACKGROUND_CONTEXT);
    assert.deepEqual(
      finished.tools.map((tool) => tool.name),
      before[0]?.tools.map((tool) => tool.name),
    );
    assert.deepEqual(finished.compaction, before[0]?.compaction);
    const active = await bConversation.agent(BACKGROUND_CONTEXT);
    const names = active.tools.map((tool) => tool.name);
    assert.equal(names.includes("bash"), false);
    assert.notDeepEqual(active.compaction, before[1]?.compaction);
  } finally {
    await fixture.close();
  }
});

function serviceCommand(marker: string): string {
  const node = JSON.stringify(process.execPath.replaceAll("\\", "/"));
  return `${node} -e 'console.log("${marker}"); setInterval(()=>console.log("${marker}"),50)'`;
}

test("tasks on two Workers use distinct Pi-backed IDs and keep separate output, streams, events, and cancellation", async () => {
  const aCommand = serviceCommand("worker-a-output");
  const bCommand = serviceCommand("worker-b-output");
  const fixture = await openTestProject({
    responses: fauxResponses((context) => {
      const message = lastNonSystem(context);
      const text = message ? messageText(message) : "";
      if (text.endsWith("Start A service.")) {
        return reply([call("bash", { command: aCommand, background: true })], {
          stopReason: "toolUse",
        });
      }
      if (text.endsWith("Start B service.")) {
        return reply([call("bash", { command: bCommand, background: true })], {
          stopReason: "toolUse",
        });
      }
      if (message?.role === "toolResult" && message.toolName === "bash") {
        return reply([call("ticket", { action: "outcome", value: "done" })], {
          stopReason: "toolUse",
        });
      }
      if (message?.role === "toolResult" && message.toolName === "ticket") {
        return reply("Service ready.");
      }
      return reply(text.startsWith("Background task ") ? "Task ended." : "Ack.");
    }),
  });
  try {
    const p = fixture.project;
    const a = await startTicket(p, { title: "Worker A", prompt: "Start A service." });
    const ownerA = {
      kind: "ticket" as const,
      ticketId: a.id,
      workerId: a.workerId,
    };
    await waitFor(async () => {
      const ticket = await p.tickets.get(a.id);
      return ticketActivity(ticket) === "replied" && ticket.activeTasks === 1;
    }, "Worker A service");

    const b = await routerSendTicket(
      p,
      a.id,
      { kind: "start", title: "B service" },
      "Start B service.",
    );
    const ownerB = {
      kind: "ticket" as const,
      ticketId: a.id,
      workerId: b.workerId,
    };
    assert.notEqual(b.workerId, a.workerId);
    await waitFor(async () => {
      const ticket = await p.tickets.get(a.id);
      return ticketActivity(ticket) === "replied" && ticket.activeTasks === 2;
    }, "Worker B service");

    const activeA = await p.backgroundTasks.list(ownerA, { status: "active" });
    const activeB = await p.backgroundTasks.list(ownerB, { status: "active" });
    assert.equal(activeA.length, 1);
    assert.equal(activeB.length, 1);
    const idA = activeA[0]?.id;
    const idB = activeB[0]?.id;
    assert.ok(idA && BackgroundTaskId.is(idA));
    assert.ok(idB && BackgroundTaskId.is(idB));
    assert.notEqual(idA, idB);
    for (const [id, workerId] of [
      [idA, a.workerId],
      [idB, b.workerId],
    ] as const) {
      const durable = await p.harness.getTask(durableTaskIdOf(id), BACKGROUND_CONTEXT);
      assert.equal(durable?.conversationId, workerConversationId(workerId));
      assert.equal(durable?.kind, BACKGROUND_SHELL_TASK_NAME);
      assert.equal(durable?.background, true);
      assert.ok(
        typeof durable?.input === "object" &&
          durable.input !== null &&
          !("taskId" in durable.input),
      );
    }
    assert.match(activeA[0]?.command ?? "", /worker-a-output/);
    assert.match(activeB[0]?.command ?? "", /worker-b-output/);
    const readA = () => p.backgroundTasks.read(ownerA, idA, { mode: "tail", bytes: 4096 });
    const readB = () => p.backgroundTasks.read(ownerB, idB, { mode: "tail", bytes: 4096 });
    await waitFor(async () => (await readA()).output.text.includes("worker-a-output"), "A log");
    await waitFor(async () => (await readB()).output.text.includes("worker-b-output"), "B log");
    const outputA = (await readA()).output.text;
    const outputB = (await readB()).output.text;
    assert.doesNotMatch(outputA, /worker-b-output/);
    assert.doesNotMatch(outputB, /worker-a-output/);

    const streamA = await p.backgroundTasks.subscribeStream(ownerA, idA);
    const streamB = await p.backgroundTasks.subscribeStream(ownerB, idB);
    try {
      assert.match(streamA.snapshot.output.text, /worker-a-output/);
      assert.doesNotMatch(streamA.snapshot.output.text, /worker-b-output/);
      assert.match(streamB.snapshot.output.text, /worker-b-output/);
      assert.doesNotMatch(streamB.snapshot.output.text, /worker-a-output/);
    } finally {
      streamA.close();
      streamB.close();
    }
    await assert.rejects(
      p.backgroundTasks.read({ kind: "ticket", ticketId: a.id, workerId: b.workerId }, idA),
      { code: "task_not_found" },
    );
    await assert.rejects(
      p.backgroundTasks.read(
        { kind: "ticket", ticketId: a.id, workerId: WorkerId.from(999999) },
        idA,
      ),
      { code: "ticket_not_found" },
    );
    await assert.rejects(p.backgroundTasks.read(ownerA, idB), { code: "task_not_found" });
    await assert.rejects(p.backgroundTasks.kill(ownerA, idB), { code: "task_not_found" });
    await assert.rejects(p.backgroundTasks.subscribeStream(ownerA, idB), {
      code: "task_not_found",
    });
    assert.equal((await p.backgroundTasks.list(ownerB, { status: "active" }))[0]?.id, idB);

    const killedA = await p.backgroundTasks.kill(ownerA, idA);
    assert.equal(killedA.status, "cancelled");
    await waitFor(async () => (await p.tickets.get(a.id)).activeTasks === 1, "only A stopped");
    const remainingB = await p.backgroundTasks.list(ownerB, { status: "active" });
    assert.equal(remainingB.length, 1);
    assert.equal(remainingB[0]?.status, "running");
    assert.match((await readB()).output.text, /worker-b-output/);

    await assert.rejects(
      routerUpdateTicket(p, a.id, {
        status: "done",
        acceptance: { reportWorkers: [a.workerId] },
      }),
      { code: "ticket_busy" },
    );
    assert.equal((await p.backgroundTasks.list(ownerB, { status: "active" })).length, 1);
    const closing = await p.tickets.stop(a.id, { status: "stopped", allWorkers: true });
    assert.equal(ticketActivity(closing), "stopping");
    await waitFor(
      async () => ticketActivity(await p.tickets.get(a.id)) === undefined,
      "service cleaned up before stopped",
    );
    assert.equal((await p.backgroundTasks.list(ownerB, { status: "active" })).length, 0);
    assert.equal((await p.tickets.results(a.id)).results.length, 2);
    await p.harness.waitForIdle(BACKGROUND_CONTEXT);
    await waitFor(() => isProjectQuiet(p), "both Workers settled");
    assert.equal((await p.tickets.get(a.id)).activeTasks, 0);
    const { events } = await p.tickets.events(a.id);
    assert.deepEqual(
      events.flatMap((event) =>
        event.type === "task.started" || event.type === "task.ended"
          ? [[event.type, event.workerId, event.dispatchNo]]
          : [],
      ),
      [
        ["task.started", a.workerId, 1],
        ["task.started", b.workerId, 2],
        ["task.ended", a.workerId, 1],
        ["task.ended", b.workerId, 2],
      ],
    );
  } finally {
    await fixture.close();
  }
});

const SleeperTask = defineTask<Record<string, never>, { phase: "wait" }, null>({
  name: "test.sleeper",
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

test("rejects lookalike, evicted, and non-shell Pi task IDs without stopping other Pi work", async () => {
  const taskManager = new TaskManager({ maxFinishedPerConversation: 0 });
  const fixture = await openTestProject({
    project: {
      taskManager,
      extensions: [defineExtension({ name: "test.sleeper", tasks: [SleeperTask] })],
    },
    responses: fauxResponses((context) => {
      const message = lastNonSystem(context);
      const text = message ? messageText(message) : "";
      if (text.endsWith("Start service.")) {
        return reply([call("bash", { command: "sleep 60", background: true })], {
          stopReason: "toolUse",
        });
      }
      if (text.endsWith("Run quick.")) {
        return reply([call("bash", { command: "echo quick-done", background: true })], {
          stopReason: "toolUse",
        });
      }
      if (message?.role === "toolResult" && message.toolName === "bash") {
        return reply([call("ticket", { action: "outcome", value: "done" })], {
          stopReason: "toolUse",
        });
      }
      if (message?.role === "toolResult" && message.toolName === "ticket") {
        return reply("Ready.");
      }
      return reply("Ack.");
    }),
  });
  try {
    const p = fixture.project;
    const a = await startTicket(p, { title: "Service", prompt: "Start service." });
    const owner = {
      kind: "ticket" as const,
      ticketId: a.id,
      workerId: a.workerId,
    };
    await waitFor(async () => {
      const ticket = await p.tickets.get(a.id);
      return ticketActivity(ticket) === "replied" && ticket.activeTasks === 1;
    }, "service running");

    const [service] = await p.backgroundTasks.list(owner, { status: "active" });
    assert.ok(service);
    assert.notEqual(service.id, "task-1");
    await assert.rejects(p.backgroundTasks.read(owner, BackgroundTaskId.from(1)), {
      code: "task_not_found",
    });
    await assert.rejects(p.backgroundTasks.kill(owner, BackgroundTaskId.from(1)), {
      code: "task_not_found",
    });
    assert.equal((await p.backgroundTasks.list(owner, { status: "active" }))[0]?.id, service.id);

    const conversationId = workerConversationId(a.workerId);
    const sleeperId = await p.harness.commit(
      (tx) =>
        tx.createTask(
          SleeperTask,
          {},
          { ownership: { kind: "conversation" }, conversationId, background: true },
        ),
      BACKGROUND_CONTEXT,
    );
    await waitFor(async () => {
      const record = await p.harness.getTask(sleeperId, BACKGROUND_CONTEXT);
      return record?.state.status === "sleeping";
    }, "sleeper task sleeping");
    const forgedId = BackgroundTaskId.from(sleeperId);
    await p.harness.commit(async (tx) => {
      const board = await tx.doc(TasksBoardDoc, conversationId);
      board.order.push(forgedId);
      await tx.doc(TaskRecordDoc, conversationId, forgedId, {
        id: forgedId,
        command: "forged non-shell entry",
        status: "running",
        startedAt: Date.now(),
      });
    }, BACKGROUND_CONTEXT);
    await assert.rejects(p.backgroundTasks.read(owner, forgedId), { code: "task_not_found" });
    await assert.rejects(p.backgroundTasks.kill(owner, forgedId), { code: "task_not_found" });
    assert.notEqual(
      (await p.harness.getTask(sleeperId, BACKGROUND_CONTEXT))?.state.status,
      "terminal",
    );
    await p.harness.abortTask(sleeperId, BACKGROUND_CONTEXT);

    const quick = await startTicket(p, { title: "Quick", prompt: "Run quick." });
    const quickOwner = {
      kind: "ticket" as const,
      ticketId: quick.id,
      workerId: quick.workerId,
    };
    await waitFor(async () => {
      const ticket = await p.tickets.get(quick.id);
      return ticketActivity(ticket) === "replied" && ticket.activeTasks === 0;
    }, "quick task finished");
    const { events: quickEvents } = await p.tickets.events(quick.id);
    const quickStarted = quickEvents.find((event) => event.type === "task.started");
    assert.ok(quickStarted?.type === "task.started");
    const quickId = quickStarted.data.taskId;
    await p.harness.waitForTask(durableTaskIdOf(quickId), BACKGROUND_CONTEXT);
    assert.deepEqual(await p.backgroundTasks.list(quickOwner), []);
    const quickConversationId = workerConversationId(quick.workerId);
    const quickBoard = await p.harness.snapshot(
      TasksBoardDoc,
      quickConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.deepEqual(quickBoard?.order ?? [], []);
    await assert.rejects(p.backgroundTasks.read(quickOwner, quickId), { code: "task_not_found" });
    await assert.rejects(p.backgroundTasks.kill(quickOwner, quickId), { code: "task_not_found" });
    assert.equal(
      (await p.harness.snapshot(TaskRecordDoc, quickConversationId, quickId, BACKGROUND_CONTEXT))
        ?.status,
      "completed",
    );

    await p.tickets.stop(a.id, { status: "stopped", allWorkers: true });
    await waitFor(
      async () => ticketActivity(await p.tickets.get(a.id)) === undefined,
      "service stopped cleanly",
    );
    assert.equal(taskManager.activeCount(), 0);
  } finally {
    taskManager.killAll();
    await fixture.close();
  }
});
