import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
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
    fixture.config.update((current) => ({
      ...current,
      limits: { ...current.limits, maxActiveWorkers: 0 },
    }));
    await p.configApplied();
    const b = await p.tickets.send(a.id, { kind: "start", title: "Worker B" }, "B2");
    const aConversation = await p.harness.conversation(
      a.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    const bConversation = await p.harness.conversation(
      b.conversationId as ConversationId,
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
    assert.ok(names.includes("powershell"));
    assert.ok(names.includes("grep"));
    assert.notDeepEqual(active.compaction, before[1]?.compaction);
  } finally {
    await fixture.close();
  }
});

function serviceCommand(marker: string): string {
  const node = JSON.stringify(process.execPath.replaceAll("\\", "/"));
  return `${node} -e 'console.log("${marker}"); setInterval(()=>console.log("${marker}"),50)'`;
}

test("same-numbered tasks on two Workers keep separate output, streams, events, and cancellation", async () => {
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
        return reply([call("ticket", { action: "update", outcome: "done" })], {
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
      conversationId: a.conversationId,
    };
    await waitFor(async () => {
      const ticket = await p.tickets.get(a.id);
      return ticket.status === "review" && ticket.activeTasks === 1;
    }, "Worker A service");

    const b = await p.tickets.send(a.id, { kind: "start", title: "B service" }, "Start B service.");
    const ownerB = {
      kind: "ticket" as const,
      ticketId: a.id,
      conversationId: b.conversationId,
    };
    assert.notEqual(b.conversationId, a.conversationId);
    assert.equal(b.run, 2);
    await waitFor(async () => {
      const ticket = await p.tickets.get(a.id);
      return ticket.status === "review" && ticket.activeTasks === 2;
    }, "Worker B service");

    const activeA = await p.backgroundTasks.list(ownerA, { status: "active" });
    const activeB = await p.backgroundTasks.list(ownerB, { status: "active" });
    assert.equal(activeA.length, 1);
    assert.equal(activeB.length, 1);
    assert.equal(activeA[0]?.id, "task-1");
    assert.equal(activeB[0]?.id, "task-1");
    assert.match(activeA[0]?.command ?? "", /worker-a-output/);
    assert.match(activeB[0]?.command ?? "", /worker-b-output/);
    const projectTasks = (await p.backgroundTasks.listProject({ status: "active" })).filter(
      (task) => task.ticketId === a.id,
    );
    assert.equal(projectTasks.length, 2);
    assert.deepEqual(
      new Set(projectTasks.map((task) => task.conversationId)),
      new Set([a.conversationId, b.conversationId]),
    );

    const readA = () => p.backgroundTasks.read(ownerA, "task-1", { mode: "tail", bytes: 4096 });
    const readB = () => p.backgroundTasks.read(ownerB, "task-1", { mode: "tail", bytes: 4096 });
    await waitFor(async () => (await readA()).output.text.includes("worker-a-output"), "A log");
    await waitFor(async () => (await readB()).output.text.includes("worker-b-output"), "B log");
    const outputA = (await readA()).output.text;
    const outputB = (await readB()).output.text;
    assert.doesNotMatch(outputA, /worker-b-output/);
    assert.doesNotMatch(outputB, /worker-a-output/);

    const streamA = await p.backgroundTasks.subscribeStream(ownerA, "task-1");
    const streamB = await p.backgroundTasks.subscribeStream(ownerB, "task-1");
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
      p.backgroundTasks.read({ kind: "ticket", ticketId: a.id, conversationId: 999999 }, "task-1"),
      { code: "ticket_not_found" },
    );

    const killedA = await p.backgroundTasks.kill(ownerA, "task-1");
    assert.equal(killedA.status, "cancelled");
    await waitFor(async () => (await p.tickets.get(a.id)).activeTasks === 1, "only A stopped");
    const remainingB = await p.backgroundTasks.list(ownerB, { status: "active" });
    assert.equal(remainingB.length, 1);
    assert.equal(remainingB[0]?.status, "running");
    assert.match((await readB()).output.text, /worker-b-output/);

    await assert.rejects(p.tickets.update(a.id, { status: "done" }), { code: "ticket_busy" });
    assert.equal((await p.backgroundTasks.list(ownerB, { status: "active" })).length, 1);
    const closing = await p.tickets.update(a.id, { status: "stopped", allWorkers: true });
    assert.equal(closing.status, "stopping");
    await waitFor(
      async () => (await p.tickets.get(a.id)).status === "stopped",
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
          ? [[event.type, event.conversationId, event.run]]
          : [],
      ),
      [
        ["task.started", a.conversationId, 1],
        ["task.started", b.conversationId, 2],
        ["task.ended", a.conversationId, 1],
        ["task.ended", b.conversationId, 2],
      ],
    );
  } finally {
    await fixture.close();
  }
});
