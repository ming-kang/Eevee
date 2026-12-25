import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { TaskManager } from "@eevee/agent";
import { TASK_NOTIFICATION_ENTRY_KIND } from "@eevee/protocol";
import { AgentInputQueueDoc, WorkerRunDoc } from "../src/docs.ts";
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
  waitForTicketWorkerCleanup,
} from "./project-fixture.ts";

const nodeBin = JSON.stringify(process.execPath.replaceAll("\\", "/"));
const serviceCmd = (label: string) =>
  `${nodeBin} -e 'console.log("${label}"); setInterval(()=>{},1000)'`;

test("normal close with running and queued tasks changes nothing and returns task info; retry after cleanup succeeds", async (t) => {
  const taskManager = new TaskManager({ maxActivePerConversation: 1 });
  t.after(() => taskManager.close(0));
  const runHold = Promise.withResolvers<void>();
  let busyStarted = false;
  let bashResults = 0;

  const f = await openTestProject({
    project: { taskManager },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Start two tasks.")) {
        return reply([call("bash", { command: serviceCmd("first-service"), background: true })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult" && text.includes("background task")) {
        bashResults++;
        if (bashResults === 1) {
          return reply(
            [call("bash", { command: serviceCmd("second-service"), background: true })],
            {
              stopReason: "toolUse",
            },
          );
        }
        return reply("Both tasks submitted.");
      }
      if (text.endsWith("Hold busy turn.")) {
        busyStarted = true;
        return runHold.promise.then(() => reply("Finished busy turn."));
      }
      if (text.includes("cancelled by the user")) return reply("Saw user cancellation.");
      return reply("Ok.");
    }, 80),
  });
  try {
    const p = f.project;
    const a = await startTicket(p, { title: "TwoTasks", prompt: "Start two tasks." });
    const owner = { kind: "ticket" as const, ticketId: a.id, workerId: a.workerId };
    await waitFor(async () => {
      const active = await p.backgroundTasks.list(owner, { status: "active" });
      return (
        active.length === 2 &&
        active.some((task) => task.status === "queued") &&
        (await p.tickets.result(a.id, a.workerId)).text === "Both tasks submitted."
      );
    }, "one running and one queued task on replied Worker");

    const beforeIdleClose = await p.tickets.get(a.id);
    const idleClose = await p.tickets.closeWorker(a.id, a.workerId);
    assert.equal(idleClose.closed, false);
    assert.equal(idleClose.reason, "background_tasks_active");
    assert.equal(idleClose.tasks?.length, 2);
    assert.ok(idleClose.tasks?.some((task) => task.status === "queued"));
    assert.ok(idleClose.tasks?.some((task) => task.status === "running"));
    for (const task of idleClose.tasks ?? []) {
      assert.ok(task.command.includes("service"));
    }
    const afterIdleRefusal = await p.tickets.get(a.id);
    assert.equal(afterIdleRefusal.workers[0]?.closedAt, undefined);
    assert.equal(afterIdleRefusal.activeTasks, 2);
    const convA = workerConversationId(a.workerId);
    assert.equal(
      (await p.harness.snapshot(WorkerRunDoc, convA, BACKGROUND_CONTEXT))?.stopping,
      undefined,
    );
    assert.equal(beforeIdleClose.activeTasks, 2);

    await routerSendTicket(p, a.id, { kind: "send", workerId: a.workerId }, "Hold busy turn.");
    await waitFor(() => busyStarted, "busy run started");
    const busyStateBefore = await p.harness.snapshot(WorkerRunDoc, convA, BACKGROUND_CONTEXT);
    const busyClose = await p.router.work.closeWorker(a.workerId, "router", BACKGROUND_CONTEXT);
    assert.equal(busyClose.closed, false);
    assert.equal(busyClose.reason, "background_tasks_active");
    const liveAfterRefusal = await p.harness.snapshot(LiveDoc, convA, BACKGROUND_CONTEXT);
    assert.ok(liveAfterRefusal?.run, "refused close must not abort the running turn");
    const stateAfterRefusal = await p.harness.snapshot(WorkerRunDoc, convA, BACKGROUND_CONTEXT);
    assert.equal(stateAfterRefusal?.stopping, undefined);
    assert.deepEqual(stateAfterRefusal, busyStateBefore);

    const active = await p.backgroundTasks.list(owner, { status: "active" });
    for (const task of active) await p.backgroundTasks.kill(owner, task.id);
    runHold.resolve();
    await waitFor(
      async () => (await p.tickets.get(a.id)).activeTasks === 0,
      "all tasks cleaned up by user",
    );
    await waitFor(async () => {
      const state = await p.harness.snapshot(WorkerRunDoc, convA, BACKGROUND_CONTEXT);
      assert.equal(state?.stopping, undefined);
      return (await p.harness.snapshot(LiveDoc, convA, BACKGROUND_CONTEXT))?.run === undefined;
    }, "busy run settled after release");

    const retry = await p.tickets.closeWorker(a.id, a.workerId);
    assert.equal(retry.closed, true);
    assert.ok(retry.ticket.workers[0]?.closedAt !== undefined);
  } finally {
    runHold.resolve();
    await f.close();
  }
});

test("stopTasks:true stops running and idle Workers' tasks without completion notices or orphans and Ticket can be deleted", async (t) => {
  const taskManager = new TaskManager();
  t.after(() => taskManager.close(0));
  const fgCommand = `${nodeBin} -e 'setTimeout(()=>{},8000)'`;

  const f = await openTestProject({
    project: { taskManager },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Idle task prompt.")) {
        return reply([call("bash", { command: serviceCmd("idle-svc"), background: true })], {
          stopReason: "toolUse",
        });
      }
      if (text.endsWith("Busy task prompt.")) {
        return reply([call("bash", { command: serviceCmd("busy-svc"), background: true })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult" && text.includes("Started background task")) {
        const isB = ctx.messages.some(
          (m) => m.role === "user" && messageText(m).includes("Busy task prompt."),
        );
        if (!isB) return reply("Idle worker ready.");
        return reply([call("bash", { command: fgCommand })], { stopReason: "toolUse" });
      }
      return reply("Router ok.");
    }, 80),
  });
  try {
    const p = f.project;
    const a = await startTicket(p, { title: "A", prompt: "Idle task prompt." });
    const ownerA = { kind: "ticket" as const, ticketId: a.id, workerId: a.workerId };
    await waitFor(
      async () => (await p.tickets.result(a.id, a.workerId)).text === "Idle worker ready.",
      "A replied with active task",
    );

    const bSent = await routerSendTicket(
      p,
      a.id,
      { kind: "start", title: "B" },
      "Busy task prompt.",
    );
    const bWorkerId = bSent.workerId;
    const ownerB = { kind: "ticket" as const, ticketId: a.id, workerId: bWorkerId };
    await waitFor(
      async () =>
        (await p.tickets.entries(a.id, bWorkerId, { order: "ascending" }, 50)).items.some((entry) =>
          JSON.stringify(entry).includes("8000"),
        ),
      "B busy in foreground command after starting task",
    );

    const closeIdle = await p.tickets.closeWorker(a.id, a.workerId, { stopTasks: true });
    assert.equal(closeIdle.closed, true);
    assert.ok(closeIdle.ticket.workers.find((w) => w.id === a.workerId)?.closedAt !== undefined);
    const closeBusy = await p.tickets.closeWorker(a.id, bWorkerId, { stopTasks: true });
    assert.equal(closeBusy.closed, true);

    await waitFor(async () => {
      const current = await p.tickets.get(a.id);
      const states = await Promise.all(
        [a.workerId, bWorkerId].map(async (wid) =>
          p.harness.snapshot(WorkerRunDoc, workerConversationId(wid), BACKGROUND_CONTEXT),
        ),
      );
      return (
        current.activeTasks === 0 &&
        taskManager.activeCount() === 0 &&
        states.every((s) => s?.stopping === undefined)
      );
    }, "persistent RunScheduler teardown cleans all tasks and clears stopping");
    const after = await p.tickets.get(a.id);
    assert.equal(after.activeTasks, 0);
    for (const wid of [a.workerId, bWorkerId]) {
      const w = after.workers.find((item) => item.id === wid);
      assert.ok(w?.closedAt !== undefined);
      const convId = workerConversationId(wid);
      const runState = await p.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT);
      assert.equal(runState?.stopping, undefined);
      assert.equal((await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT))?.run, undefined);
      const { items } = await p.tickets.entries(a.id, wid, { order: "ascending" }, 100);
      assert.equal(
        items.filter((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND).length,
        0,
        "cancellation produced no completion notice entry",
      );
    }
    for (const owner of [ownerA, ownerB]) {
      const records = await p.backgroundTasks.list(owner, { status: "finished" });
      assert.ok(records.length >= 1);
      assert.ok(records.every((record) => record.status === "cancelled"));
    }

    assert.deepEqual((await p.harness.snapshot(AgentInputQueueDoc, BACKGROUND_CONTEXT))?.items, []);
    const deleted = await p.tickets.delete(a.id);
    assert.equal(deleted, a.id);
  } finally {
    await f.close();
  }
});

test("Router worker close tool returns structured refusal guidance and stopTasks closes", async (t) => {
  const taskManager = new TaskManager();
  t.after(() => taskManager.close(0));
  const f = await openTestProject({
    project: { taskManager },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("Invoke ")) {
        const calls = JSON.parse(text.slice(7)) as {
          name: string;
          args: Record<string, unknown>;
        }[];
        return reply(
          calls.map((item) => call(item.name, item.args as Parameters<typeof call>[1])),
          { stopReason: "toolUse" },
        );
      }
      if (text.endsWith("Start svc for tool close.")) {
        return reply([call("bash", { command: serviceCmd("tool-close-svc"), background: true })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult" && last.toolName === "bash") return reply("Svc started.");
      if (last?.role === "toolResult" && last.toolName === "worker") return reply("Router done.");
      return reply("Ok.");
    }, 100),
  });
  try {
    const p = f.project;
    const a = await startTicket(p, { title: "ToolClose", prompt: "Start svc for tool close." });
    await waitFor(
      async () => (await p.tickets.result(a.id, a.workerId)).text === "Svc started.",
      "worker service started",
    );

    const invoke = async (args: Record<string, unknown>) => {
      await waitFor(() => isProjectQuiet(p), "quiet before tool invoke");
      const before = (
        await p.root.entries({ order: "ascending" }, 1000, undefined, BACKGROUND_CONTEXT)
      ).items
        .flatMap((entry) => entry.model ?? [])
        .filter((m) => m.role === "toolResult" && m.toolName === "worker").length;
      await p.router.send(`Invoke ${JSON.stringify([{ name: "worker", args }])}`);
      await waitFor(async () => {
        const items = (
          await p.root.entries({ order: "ascending" }, 1000, undefined, BACKGROUND_CONTEXT)
        ).items;
        return (
          items
            .flatMap((entry) => entry.model ?? [])
            .filter((m) => m.role === "toolResult" && m.toolName === "worker").length > before
        );
      }, "worker tool result");
      const items = (
        await p.root.entries({ order: "ascending" }, 1000, undefined, BACKGROUND_CONTEXT)
      ).items;
      const results = items
        .flatMap((entry) => entry.model ?? [])
        .filter((m) => m.role === "toolResult" && m.toolName === "worker");
      const lastResult = results.at(-1);
      assert.ok(lastResult && lastResult.role === "toolResult");
      return messageText(lastResult);
    };

    const refusedText = await invoke({ action: "close", workerId: a.workerId });
    assert.match(refusedText, /closed: false/);
    assert.match(refusedText, /background_tasks_active/);
    assert.match(refusedText, /running/);
    assert.match(refusedText, /tool-close-svc/);
    assert.match(refusedText, /worker send/);
    assert.match(refusedText, /stopTasks: true/);
    assert.equal((await p.tickets.get(a.id)).workers[0]?.closedAt, undefined);

    const stoppedText = await invoke({ action: "close", workerId: a.workerId, stopTasks: true });
    assert.match(stoppedText, /Closed Worker/);
    assert.ok((await p.tickets.get(a.id)).workers[0]?.closedAt !== undefined);
    await waitFor(
      () => taskManager.activeCount() === 0,
      "RunScheduler teardown stops tool-close task",
    );
  } finally {
    await f.close();
  }
});

test("strict Ticket close rejects with open Workers without closing any of them", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => reply("Ready."), 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "First", prompt: "First work." });
  const b = await routerSendTicket(p, a.id, { kind: "start", title: "Second" }, "Second work.");
  await waitFor(() => isProjectQuiet(p), "both Workers replied");
  const before = await p.tickets.get(a.id);
  const firstClosedAt = before.workers.find((w) => w.id === a.workerId)?.closedAt;

  await assert.rejects(p.tickets.close(a.id), { code: "ticket_busy" });
  const afterRefusal = await p.tickets.get(a.id);
  assert.equal(afterRefusal.closedAt, undefined);
  assert.deepEqual(
    afterRefusal.workers.map((w) => w.closedAt),
    [firstClosedAt, undefined],
  );
  assert.equal("closeCascade" in p.tickets, false);

  await p.tickets.closeWorker(a.id, a.workerId);
  await assert.rejects(p.tickets.close(a.id), { code: "ticket_busy" });
  assert.equal((await p.tickets.get(a.id)).closedAt, undefined);
  assert.ok(
    (await p.tickets.get(a.id)).workers.find((w) => w.id === b.workerId)?.closedAt === undefined,
  );

  await p.tickets.closeWorker(a.id, b.workerId);
  const closed = await p.tickets.close(a.id);
  assert.ok(closed.closedAt !== undefined);
  assert.ok(closed.workers.every((w) => w.closedAt !== undefined));
});

test("user closeWorker with stopTasks stops only that Workers tasks and strict close follows after cleanup", async (t) => {
  const taskManager = new TaskManager();
  t.after(() => taskManager.close(0));
  const f = await openTestProject({
    project: { taskManager },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Start svc.")) {
        return reply([call("bash", { command: serviceCmd("target-svc"), background: true })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult" && text.includes("background task")) {
        return reply("Target svc ready.");
      }
      return reply("Peer ready.");
    }, 40),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "Svc owner", prompt: "Start svc." });
  await waitFor(
    async () => (await p.tickets.result(a.id, a.workerId)).text === "Target svc ready.",
    "background service started",
  );
  const b = await routerSendTicket(p, a.id, { kind: "start", title: "Peer" }, "Peer work.");
  await waitFor(() => isProjectQuiet(p), "peer replied");

  await assert.rejects(p.tickets.close(a.id), { code: "ticket_busy" });
  const stopped = await p.tickets.closeWorker(a.id, a.workerId, { stopTasks: true });
  assert.equal(stopped.closed, true);
  await waitFor(
    async () => (await p.tickets.get(a.id)).activeTasks === 0 && taskManager.activeCount() === 0,
    "stopped Worker background task cleaned",
  );
  const afterStop = await p.tickets.get(a.id);
  assert.equal(afterStop.closedAt, undefined);
  assert.equal(afterStop.workers.find((w) => w.id === b.workerId)?.closedAt, undefined);

  await p.tickets.closeWorker(a.id, b.workerId);
  await waitForTicketWorkerCleanup(p, await p.tickets.get(a.id));
  const closed = await p.tickets.close(a.id);
  assert.ok(closed.closedAt !== undefined);
  await waitFor(async () => {
    const queue = await p.harness.snapshot(AgentInputQueueDoc, BACKGROUND_CONTEXT);
    return queue?.items.length === 0;
  }, "AgentInputQueue cleared");
  assert.equal(await p.tickets.delete(a.id), a.id);
});
