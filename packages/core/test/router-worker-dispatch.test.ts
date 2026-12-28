import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { TicketId, WorkerId } from "@eevee/protocol";
import { RouterDispatchEntry, TicketDoc } from "../src/docs.ts";
import type { RouterTicketDeps } from "../src/extensions/router.ts";
import { createRouterWorkerTool } from "../src/extensions/router-worker.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  type ProjectFixture,
  routerCreateTicket,
  routerSendTicket,
  waitFor,
  waitForTicketWorkerCleanup,
} from "./project-fixture.ts";

async function ticketRevision(project: ProjectFixture["project"], id: TicketId): Promise<number> {
  const revision = (await project.harness.snapshot(TicketDoc, id, context))?.ticket?.revision;
  assert.ok(revision !== undefined);
  return revision;
}

async function closeAndDeleteReadyTicket(
  project: ProjectFixture["project"],
  id: TicketId,
  deleteAfter = false,
): Promise<void> {
  const initial = await project.tickets.get(id);
  for (const worker of initial.workers) {
    if (worker.closedAt === undefined)
      await project.router.work.closeWorker(worker.id, "router", context, { stopTasks: true });
  }
  await waitForTicketWorkerCleanup(project, initial);
  await waitFor(async () => {
    const ticket = await project.tickets.get(id);
    return ticket.workers.every((worker) => worker.closedAt !== undefined);
  }, "workers closed before Ticket close");
  await project.tickets.close(id, {
    revision: await ticketRevision(project, id),
    requestId: randomUUID(),
  });
  if (deleteAfter) {
    await project.tickets.delete(id, {
      revision: await ticketRevision(project, id),
      requestId: randomUUID(),
    });
  }
}

test("worker start results keep dispatch IDs in transcript details alongside structuredOutput", async () => {
  const send: RouterTicketDeps["send"] = async (ticketId) => ({
    ticket: {
      id: ticketId,
      content: "# Dispatch\n",
      revision: 1,
      contentUpdatedAt: 1,
      workers: [],
      activeTasks: 0,
      failedTasks: 0,
      createdAt: 1,
      updatedAt: 1,
    },
    workerId: WorkerId.from(42),
  });
  const tool = createRouterWorkerTool({
    send,
    closeWorker: (() => Promise.reject(new Error("unused"))) as RouterTicketDeps["closeWorker"],
  });
  const api = {
    taskId: 77,
  } as unknown as ToolExecutionApi;
  const args = {
    action: "start" as const,
    profile: "Balanced",
    ticketId: TicketId.from(1),
    title: "Memo worker",
    prompt: "Only once",
  };

  const first = await tool.execute(args, api, context);
  const replay = await tool.execute(args, api, context);
  const expectedIds = { workerId: WorkerId.from(42), ticketId: TicketId.from(1) };
  assert.deepEqual(first.details, expectedIds);
  assert.deepEqual(first.structuredOutput, expectedIds);
  assert.deepEqual(replay.details, expectedIds);
  assert.deepEqual(replay.structuredOutput, expectedIds);

  const fixture = await openTestProject({
    prefix: "eevee-core-worker-dispatch-",
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last).startsWith("Dispatch now")) {
        return fauxAssistantMessage(
          [
            fauxToolCall("worker", {
              action: "start",
              profile: "Balanced",
              ticketId: "t-1",
              title: "UI summary",
              prompt: "Build the summary",
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "user" && messageText(last).startsWith("[Worker ")) {
        return fauxAssistantMessage([fauxToolCall("end_turn", {})], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("worker-done");
    }, 30),
  });
  try {
    const ticket = await routerCreateTicket(fixture.project, { content: "# Dispatch\n" });
    assert.equal(ticket.id, TicketId.from(1));
    await fixture.project.router.send("Dispatch now");
    await waitFor(() => isProjectQuiet(fixture.project), "dispatch settled");
    const stored = (
      await fixture.project.root.entries({ order: "ascending" }, 1000, undefined, context)
    ).items
      .flatMap((entry) => entry.model ?? [])
      .find(
        (message): message is ToolResultMessage =>
          message.role === "toolResult" && message.toolName === "worker",
      );
    assert.ok(stored);
    assert.equal(stored.isError, false);
    const details = stored.details as { workerId?: unknown; ticketId?: unknown } | undefined;
    assert.ok(details && WorkerId.is(details.workerId));
    assert.equal(details.ticketId, ticket.id);
  } finally {
    await fixture.close();
  }
});

async function countDispatches(project: ProjectFixture["project"]): Promise<number> {
  const root = await project.harness.conversation(ROOT_CONVERSATION_ID, context);
  assert.ok(root);
  return (await root.entries({ order: "ascending" }, 1000, undefined, context)).items.filter(
    (entry) => entry.kind === RouterDispatchEntry.kind,
  ).length;
}

function outputWorkerId(result: { structuredOutput?: unknown }): WorkerId {
  const output = result.structuredOutput;
  assert.ok(typeof output === "object" && output !== null && !Array.isArray(output));
  assert.ok("workerId" in output && WorkerId.is(output.workerId));
  return output.workerId;
}

function toolApi(f: ProjectFixture, taskId: number): ToolExecutionApi {
  return {
    taskId,
    snapshot: (...args: unknown[]) =>
      (f.project.harness.snapshot as (...input: unknown[]) => unknown)(...args),
    commit: (fn: (tx: never) => unknown, ctx: unknown) =>
      f.project.harness.commit(fn as never, ctx as typeof context),
    memo: () => {
      throw new Error("worker tool must not use api.memo");
    },
  } as unknown as ToolExecutionApi;
}

test("sendTicket replays receipts before closed or launch checks and rejects taskId reuse with different operations", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => fauxAssistantMessage("Done."), 30),
  });
  t.after(() => f.close());
  const project = f.project;
  const ticket = await routerCreateTicket(project, { content: "# Reliable dispatch\n" });
  const other = await routerCreateTicket(project, { content: "# Other ticket\n" });
  const target = { kind: "start", profile: "Balanced", title: "  Builder  " } as const;
  const taskId = 424_242;
  const first = await routerSendTicket(project, ticket.id, target, "Build it", taskId);
  assert.equal(first.ticket.workers.length, 1);
  assert.equal(first.ticket.workers[0]?.id, first.workerId);
  assert.equal(first.ticket.workers[0]?.title, "Builder");
  await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", workerId: first.workerId },
    "Extra guidance",
    taskId + 1,
  );
  await waitFor(() => isProjectQuiet(project), "initial Worker replies");

  const mismatch = { code: "idempotency_mismatch" };
  await assert.rejects(
    routerSendTicket(
      project,
      ticket.id,
      { kind: "start", profile: "Balanced", title: "Renamed" },
      "Build it",
      taskId,
    ),
    mismatch,
  );
  await assert.rejects(
    routerSendTicket(
      project,
      ticket.id,
      { kind: "start", profile: "Quick", title: "Builder" },
      "Build it",
      taskId,
    ),
    mismatch,
  );
  await assert.rejects(
    routerSendTicket(project, ticket.id, target, "Changed prompt", taskId),
    mismatch,
  );
  await assert.rejects(
    routerSendTicket(
      project,
      ticket.id,
      { kind: "send", workerId: first.workerId },
      "Build it",
      taskId,
    ),
    mismatch,
  );
  await assert.rejects(routerSendTicket(project, other.id, target, "Build it", taskId), mismatch);

  const trimmedReplay = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "Builder" },
    "Build it",
    taskId,
  );
  assert.equal(trimmedReplay.workerId, first.workerId);

  const concurrentTask = taskId + 100;
  const pair = await Promise.allSettled([
    routerSendTicket(
      project,
      ticket.id,
      { kind: "send", workerId: first.workerId },
      "Race A",
      concurrentTask,
    ),
    routerSendTicket(
      project,
      ticket.id,
      { kind: "send", workerId: first.workerId },
      "Race B",
      concurrentTask,
    ),
  ]);
  assert.equal(pair.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(
    pair.filter(
      (result) =>
        result.status === "rejected" &&
        (result.reason as { code?: string }).code === "idempotency_mismatch",
    ).length,
    1,
  );
  await waitFor(() => isProjectQuiet(project), "post-race replies");

  const dispatchesBeforeClose = await countDispatches(project);
  await closeAndDeleteReadyTicket(project, ticket.id);
  assert.equal((await project.tickets.get(ticket.id)).closedAt !== undefined, true);

  const closedStartReplay = await routerSendTicket(project, ticket.id, target, "Build it", taskId);
  assert.equal(closedStartReplay.workerId, first.workerId);
  const closedSendReplay = await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", workerId: first.workerId },
    "Extra guidance",
    taskId + 1,
  );
  assert.equal(closedSendReplay.workerId, first.workerId);

  await project.tickets.open(ticket.id, {
    revision: await ticketRevision(project, ticket.id),
    requestId: randomUUID(),
  });
  f.config.update((config) => ({
    ...config,
    modelSlots: { ...config.modelSlots, workers: {} },
  }));
  await project.configApplied();

  const restarted = await f.restart();
  const reopenedStart = await routerSendTicket(restarted, ticket.id, target, "Build it", taskId);
  assert.equal(reopenedStart.workerId, first.workerId);
  assert.equal(reopenedStart.ticket.workers.length, 1);
  assert.equal(await countDispatches(restarted), dispatchesBeforeClose);
});

test("worker start and send tool replay after close, reopen and config changes does not duplicate or fail", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => fauxAssistantMessage("Done."), 30),
  });
  t.after(() => f.close());
  const tool = createRouterWorkerTool({
    send: (id, target, content, taskId, ctx) =>
      f.project.router.work.send(id, target, content, taskId, ctx),
    closeWorker: (workerId, by, ctx, options) =>
      f.project.router.work.closeWorker(workerId, by, ctx, options),
  });
  const project = f.project;
  const ticket = await routerCreateTicket(project, { content: "# Tool replay\n" });
  const startArgs = {
    action: "start" as const,
    ticketId: ticket.id,
    title: "Tool builder",
    prompt: "Initial assignment",
    profile: "Balanced" as const,
  };
  const started = await tool.execute(startArgs, toolApi(f, 610_001), context);
  assert.notEqual(started.isError, true);
  const workerId = outputWorkerId(started);

  const sendArgs = { action: "send" as const, workerId, message: "Second input" };
  const sent = await tool.execute(sendArgs, toolApi(f, 610_002), context);
  assert.notEqual(sent.isError, true);
  await waitFor(() => isProjectQuiet(f.project), "Worker completed tool inputs");

  await f.project.router.work.closeWorker(workerId, "router", context, { stopTasks: true });
  await waitForTicketWorkerCleanup(f.project, await f.project.tickets.get(ticket.id));
  const closedWorkerSendReplay = await tool.execute(sendArgs, toolApi(f, 610_002), context);
  assert.notEqual(closedWorkerSendReplay.isError, true);
  assert.equal(outputWorkerId(closedWorkerSendReplay), workerId);

  await closeAndDeleteReadyTicket(f.project, ticket.id);
  await f.project.tickets.open(ticket.id, {
    revision: await ticketRevision(f.project, ticket.id),
    requestId: randomUUID(),
  });
  f.config.update((config) => ({
    ...config,
    modelSlots: { ...config.modelSlots, workers: {} },
  }));
  await f.project.configApplied();
  const reopened = await f.restart();

  const replayedStart = await tool.execute(startArgs, toolApi(f, 610_001), context);
  const replayedSend = await tool.execute(sendArgs, toolApi(f, 610_002), context);
  assert.notEqual(replayedStart.isError, true);
  assert.notEqual(replayedSend.isError, true);
  assert.equal(outputWorkerId(replayedStart), workerId);
  assert.equal(outputWorkerId(replayedSend), workerId);
  assert.equal((await reopened.tickets.get(ticket.id)).workers.length, 1);
});

test("deleted Tickets are not recreated by sendTicket or worker tool replays", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => fauxAssistantMessage("Done."), 30),
  });
  t.after(() => f.close());
  const tool = createRouterWorkerTool({
    send: (id, target, content, taskId, ctx) =>
      f.project.router.work.send(id, target, content, taskId, ctx),
    closeWorker: (workerId, by, ctx, options) =>
      f.project.router.work.closeWorker(workerId, by, ctx, options),
  });
  const ticket = await routerCreateTicket(f.project, { content: "# Ephemeral\n" });
  const startArgs = {
    action: "start" as const,
    ticketId: ticket.id,
    title: "Ephemeral worker",
    prompt: "Do ephemeral work",
    profile: "Balanced" as const,
  };
  const started = await tool.execute(startArgs, toolApi(f, 620_001), context);
  assert.notEqual(started.isError, true);
  const workerId = outputWorkerId(started);
  await tool.execute(
    { action: "send" as const, workerId, message: "Ephemeral guidance" },
    toolApi(f, 620_002),
    context,
  );
  await waitFor(() => isProjectQuiet(f.project), "ephemeral Worker replies");

  await closeAndDeleteReadyTicket(f.project, ticket.id, true);
  assert.deepEqual(await f.project.tickets.list(), []);
  const dispatchesBeforeReplay = await countDispatches(f.project);

  await assert.rejects(
    routerSendTicket(
      f.project,
      ticket.id,
      { kind: "start", profile: "Balanced", title: "Ephemeral worker" },
      "Do ephemeral work",
      620_001,
    ),
    { code: "ticket_not_found" },
  );
  const replayedStart = await tool.execute(startArgs, toolApi(f, 620_001), context);
  const replayedSend = await tool.execute(
    { action: "send" as const, workerId, message: "Ephemeral guidance" },
    toolApi(f, 620_002),
    context,
  );
  assert.equal(replayedStart.isError, true);
  assert.equal(replayedSend.isError, true);
  assert.deepEqual(await f.project.tickets.list(), []);
  assert.equal(
    (await f.project.harness.snapshot(TicketDoc, ticket.id, context))?.ticket,
    undefined,
  );
  assert.equal(await countDispatches(f.project), dispatchesBeforeReplay);
});
