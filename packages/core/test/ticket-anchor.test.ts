import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import {
  type Cursor,
  type Harness,
  ROOT_CONVERSATION_ID,
  type TaskId,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { TicketId, WorkerId } from "@eevee/protocol";
import { AgentScheduleDoc, RouterDispatchEntry } from "../src/docs.ts";
import type { RouterTicketDeps } from "../src/extensions/router.ts";
import { createRouterWorkerTool } from "../src/extensions/router-worker.ts";
import { TICKET_ANCHOR_TASK_NAME } from "../src/ticket-anchor.ts";
import { readStoredTicket } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

async function sleepingAnchor(harness: Harness, id: TaskId) {
  await waitFor(async () => {
    const task = await harness.getTask(id, context);
    return task?.state.status === "sleeping";
  }, "anchor sleeping");
  const task = await harness.getTask(id, context);
  assert.ok(task && task.state.status === "sleeping");
  assert.equal(task.kind, TICKET_ANCHOR_TASK_NAME);
  assert.equal(task.background, true);
  assert.equal(task.conversationId, ROOT_CONVERSATION_ID);
  assert.equal(task.state.until, undefined);
  assert.equal(task.state.signals?.length, 1);
  return task;
}

test("ticket anchor task owns Worker conversations without waking the scheduler or blocking eviction", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("Done."), 20) });
  t.after(() => f.close());
  const { project } = f;

  const a = await startTicket(project, { title: "Alpha", prompt: "A work" });
  const a2 = await routerSendTicket(project, a.id, { kind: "start", title: "Alpha2" }, "A2 work");
  const b = await startTicket(project, { title: "Beta", prompt: "B work" });
  await waitFor(() => isProjectQuiet(project), "workers quiet");

  const storedA = await readStoredTicket(project.harness, a.id, context);
  const storedB = await readStoredTicket(project.harness, b.id, context);
  assert.notEqual(storedA.anchorTaskId, storedB.anchorTaskId);

  await sleepingAnchor(project.harness, storedA.anchorTaskId);
  await sleepingAnchor(project.harness, storedB.anchorTaskId);
  await project.settled();
  await waitFor(async () => project.canEvict(), "anchor tasks do not block eviction");
  assert.equal(project.harness.wake().active, false);
  assert.equal(project.harness.wake().at, undefined);
  assert.equal(await project.needsRecovery(), false);

  const scanned = await project.harness.commit(async (tx) => {
    const aRecords = [];
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanConversations({ ownerTaskId: storedA.anchorTaskId }, 1, cursor);
      aRecords.push(...page.items);
      cursor = page.next;
    } while (cursor);
    const w1 = await tx.conversation(workerConversationId(a.workerId));
    const wb = await tx.conversation(workerConversationId(b.workerId));
    return { aRecords, w1, wb };
  }, context);

  assert.deepEqual(
    scanned.aRecords.map((record) => record.id).sort((x, y) => x - y),
    [a.workerId, a2.workerId].map(workerConversationId).sort((x, y) => x - y),
  );
  assert.deepEqual(scanned.w1?.owner, {
    conversationId: ROOT_CONVERSATION_ID,
    taskId: storedA.anchorTaskId,
  });
  assert.deepEqual(scanned.wb?.owner, {
    conversationId: ROOT_CONVERSATION_ID,
    taskId: storedB.anchorTaskId,
  });
  assert.deepEqual(
    storedA.workers.map((w) => w.id),
    [a.workerId, a2.workerId],
  );
  assert.equal(
    (
      await project.agents.entries(
        { kind: "worker", ticketId: a.id, workerId: a.workerId },
        { order: "ascending" },
        1,
      )
    ).items[0]?.conversationId,
    workerConversationId(a.workerId),
  );

  const root = await project.harness.conversation(ROOT_CONVERSATION_ID, context);
  assert.ok(root);
  await root.abort(context);
  const afterAbort = await sleepingAnchor(project.harness, storedA.anchorTaskId);
  assert.equal(afterAbort.abortRequested, false);
  assert.equal(
    (await project.harness.getTask(storedB.anchorTaskId, context))?.state.status,
    "sleeping",
  );
  await waitFor(() => !project.harness.wake().active, "no active wake after router abort");

  const reopened = await f.restart();
  const restored = await reopened.harness.getTask(storedA.anchorTaskId, context);
  assert.equal(restored?.state.status, "sleeping");
  assert.equal(restored?.kind, TICKET_ANCHOR_TASK_NAME);
  assert.equal(restored?.abortRequested, false);
  assert.equal(
    (await reopened.tickets.get(a.id)).workers.some((w) => w.id === a.workerId),
    true,
  );

  const anchorB = storedB.anchorTaskId;
  await reopened.harness.abortTask(anchorB, context);
  const settled = await reopened.harness.waitForTask(anchorB, context);
  const { outcome } = settled.state;
  assert.equal(outcome.status, "aborted");
  assert.equal(outcome.status === "aborted" ? outcome.reason : "", "ticket-closed");
});

test("same taskId replay deduplicates beyond the removed 200-entry window", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const { project } = f;
  const { id } = await routerCreateTicket(project, { content: "# Ring\n" });
  const first = await routerSendTicket(
    project,
    id,
    { kind: "start", title: "First" },
    "Initial prompt",
    500_000,
  );
  for (let i = 1; i <= 205; i++) {
    await routerSendTicket(
      project,
      id,
      { kind: "send", workerId: first.workerId },
      `Follow-up ${i}`,
      500_000 + i,
    );
  }
  const before = await project.tickets.get(id);
  const root = await project.harness.conversation(ROOT_CONVERSATION_ID, context);
  assert.ok(root);
  const countDispatches = async () =>
    (await root.entries({ order: "ascending" }, 500, undefined, context)).items.filter(
      (entry) => entry.kind === RouterDispatchEntry.kind,
    ).length;
  const dispatchCountBefore = await countDispatches();

  const replay = await routerSendTicket(
    project,
    id,
    { kind: "start", title: "Changed title" },
    "Different prompt that must not run",
    500_000,
  );
  assert.equal(replay.workerId, first.workerId);
  assert.equal(replay.ticket.workers.length, 1);
  assert.deepEqual(await project.tickets.get(id), before);

  const [p1, p2] = await Promise.all([
    routerSendTicket(
      project,
      id,
      { kind: "send", workerId: first.workerId },
      "Concurrent",
      900_001,
    ),
    routerSendTicket(
      project,
      id,
      { kind: "send", workerId: first.workerId },
      "Concurrent",
      900_001,
    ),
  ]);
  assert.equal(p1.workerId, first.workerId);
  assert.equal(p2.workerId, first.workerId);

  assert.equal(await countDispatches(), dispatchCountBefore + 1);
  const queue = (await project.harness.snapshot(AgentScheduleDoc, context))?.items ?? [];
  assert.equal(queue.filter((item) => item.requestId === "eevee.worker-input:900001").length, 1);
});

test("worker start tool replay uses api.memo without dispatching a second time", async () => {
  const memos = new Map<string, unknown>();
  let sends = 0;
  const send: RouterTicketDeps["send"] = async (ticketId) => {
    sends++;
    return {
      ticket: {
        id: ticketId,
        content: "# Memo\n",
        workers: [],
        activeTasks: 0,
        failedTasks: 0,
        createdAt: 1,
        updatedAt: 1,
      },
      workerId: WorkerId.from(42),
    };
  };
  const tool = createRouterWorkerTool({
    send,
    closeWorker: (() => Promise.reject(new Error("unused"))) as RouterTicketDeps["closeWorker"],
  });
  const api = {
    taskId: 77,
    memo: (name: string, candidateOrContext: unknown, maybeContext?: unknown) => {
      if (maybeContext === undefined) return Promise.resolve(memos.get(name));
      if (!memos.has(name)) memos.set(name, candidateOrContext);
      return Promise.resolve(memos.get(name));
    },
  } as unknown as ToolExecutionApi;
  const args = {
    action: "start" as const,
    ticketId: TicketId.from(1),
    title: "Memo worker",
    prompt: "Only once",
  };

  const first = await tool.execute(args, api, context);
  const replay = await tool.execute(args, api, context);
  assert.equal(sends, 1);
  assert.deepEqual(replay, first);
});
