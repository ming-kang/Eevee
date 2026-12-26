import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { TASK_NOTIFICATION_ENTRY_KIND } from "@eevee/protocol";
import { AgentScheduleDoc } from "../src/docs.ts";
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
import { injectTaskResult, isRouterCall, isWorkerCall, rootWorkerReplies } from "./task-fixture.ts";

test("task results for a busy Worker enter native steer inbox directly and batch into one model turn", async (t) => {
  let workerCalls = 0;
  const gate = Promise.withResolvers<void>();
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router noted.");
      workerCalls++;
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      const allText = ctx.messages.map(messageText).join("\n");
      if (text.endsWith("Hold foreground.")) {
        await gate.promise;
        return reply([call("bash", { command: "echo ready" })], {
          stopReason: "toolUse",
        });
      }
      if (allText.includes("BATCH-FIRST-MARK") && allText.includes("BATCH-SECOND-MARK")) {
        return reply("BATCHED-ONE-ANSWER");
      }
      return reply("UNEXPECTED-SEPARATE-TURN");
    }, 20),
  });
  t.after(() => {
    gate.resolve();
    return f.close();
  });
  const p = f.project;
  const a = await startTicket(p, { title: "BusyBatch", prompt: "Hold foreground." });
  const convId = workerConversationId(a.workerId);
  await waitFor(() => workerCalls === 1, "Worker is generating");
  const markers = ["BATCH-FIRST-MARK", "BATCH-SECOND-MARK"] as const;
  for (const marker of markers) await injectTaskResult(p, convId, marker);

  const inbox = await p.harness.snapshot(InboxDoc, convId, BACKGROUND_CONTEXT);
  assert.equal(
    inbox?.items.filter(
      (item) =>
        item.mode === "steer" && markers.some((marker) => String(item.content).includes(marker)),
    ).length,
    2,
    "both results queued as native inbox steers",
  );
  const queue = await p.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT);
  assert.equal(
    queue?.items.some((item) => item.conversationId === convId) ?? false,
    false,
    "busy Worker results bypass wake queue",
  );

  gate.resolve();
  await waitFor(
    async () =>
      (await p.tickets.result(a.id, a.workerId)).text === "BATCHED-ONE-ANSWER" &&
      (await isProjectQuiet(p)),
    "Worker answers batched task results",
    15_000,
  );
  assert.equal(workerCalls, 2, "two results consumed in one model call rather than one call each");

  const { items } = await p.agents.entries(
    { kind: "worker", ticketId: a.id, workerId: a.workerId },
    { order: "ascending" },
    200,
  );
  const notices = items.filter((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND);
  assert.equal(notices.length, 2, "each result keeps its own notification entry");

  const reports = (await rootWorkerReplies(p)).filter(
    (r) => r.workerId === a.workerId && r.body.includes("BATCHED-ONE-ANSWER"),
  );
  assert.equal(reports.length, 1, "Worker reply reported to Router once without duplicate answers");
});

test("task results steer into a Worker continuing after message_router and batch into one model turn", async (t) => {
  let workerCalls = 0;
  let batchedFinal = false;
  const nodeBin = JSON.stringify(process.execPath.replaceAll("\\", "/"));
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router noted.");
      workerCalls++;
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.endsWith("Ask then continue.")) {
        return reply([call("message_router", { message: "Which environment?" })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult" && last.toolName === "message_router") {
        return reply([call("bash", { command: `${nodeBin} -e 'setTimeout(()=>{},600)'` })], {
          stopReason: "toolUse",
        });
      }
      const allText = ctx.messages.map(messageText).join("\n");
      if (
        ctx.messages.some(
          (message) => message.role === "toolResult" && message.toolName === "bash",
        ) &&
        allText.includes("STEERED-TASK-ALPHA") &&
        allText.includes("STEERED-TASK-BETA")
      ) {
        batchedFinal = true;
        return reply("TASKS-BATCHED-AFTER-MESSAGE");
      }
      return reply("UNEXPECTED-PREMATURE-TURN");
    }, 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "Nonblocking", prompt: "Ask then continue." });
  const convId = workerConversationId(a.workerId);
  await waitFor(
    async () =>
      (await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT))?.tools?.some(
        (slot) => slot.name === "bash" && slot.status === "running",
      ) === true,
    "Worker reached independent bash work after message_router",
  );
  for (const marker of ["STEERED-TASK-ALPHA", "STEERED-TASK-BETA"]) {
    await injectTaskResult(p, convId, marker);
  }

  assert.equal((await workerOf(p, a.id, a.workerId)).activity, "running");
  const live = await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
  assert.equal(
    live?.tools?.some(
      (slot) =>
        slot.name === "message_router" && (slot.status === "sleeping" || slot.status === "waiting"),
    ),
    false,
  );
  const inbox = await p.harness.snapshot(InboxDoc, convId, BACKGROUND_CONTEXT);
  assert.equal(
    inbox?.items.filter((item) => item.mode === "steer").length,
    2,
    "both task results queued as steers into the active Worker run",
  );

  await waitFor(
    async () =>
      (await p.tickets.result(a.id, a.workerId)).text === "TASKS-BATCHED-AFTER-MESSAGE" &&
      (await isProjectQuiet(p)),
    "Worker consumes steered task results together",
    15_000,
  );
  assert.equal(batchedFinal, true);
  assert.equal(
    workerCalls,
    3,
    "initial, post-receipt tool, and one batched task-result model call",
  );
  const { items } = await p.agents.entries(
    { kind: "worker", ticketId: a.id, workerId: a.workerId },
    { order: "ascending" },
    200,
  );
  assert.equal(items.filter((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND).length, 2);
});

test("task results for a busy Router queue as native steers and are consumed together", async (t) => {
  const routerGate = Promise.withResolvers<void>();
  let routerCalls = 0;
  let routerBatched = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      if (!isRouterCall(ctx)) return reply("Ack.");
      routerCalls++;
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      const allText = ctx.messages.map(messageText).join("\n");
      if (text.endsWith("Hold Router.")) {
        await routerGate.promise;
        return reply("Router held answer.");
      }
      if (allText.includes("ROOT-BUSY-MARK-1") && allText.includes("ROOT-BUSY-MARK-2")) {
        routerBatched = true;
        return reply("Router consumed both.");
      }
      return reply("Router extra turn.");
    }, 20),
  });
  t.after(() => {
    routerGate.resolve();
    return f.close();
  });
  const p = f.project;
  await p.router.send("Hold Router.");
  await waitFor(() => routerCalls === 1, "Router is generating");
  for (const marker of ["ROOT-BUSY-MARK-1", "ROOT-BUSY-MARK-2"]) {
    await injectTaskResult(p, p.root.id, marker);
  }
  const queue = await p.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT);
  assert.equal(queue?.items.some((item) => item.conversationId === p.root.id) ?? false, false);
  routerGate.resolve();
  await waitFor(
    async () =>
      (await p.root.context(BACKGROUND_CONTEXT)).entries.some((entry) =>
        (entry.model ?? []).some((m) => messageText(m).includes("Router consumed both.")),
      ) && (await isProjectQuiet(p)),
    "Router consumed batched task results",
    10_000,
  );
  assert.equal(routerBatched, true);
  assert.equal(
    routerCalls,
    2,
    "Router consumed both steered results together in one follow-up turn",
  );
});
