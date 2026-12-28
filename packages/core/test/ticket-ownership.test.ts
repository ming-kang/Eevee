import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { LiveDoc, ROOT_CONVERSATION_ID, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { TicketId, WorkerId } from "@eevee/protocol";
import { AgentScheduleDoc, RouterDispatchEntry, WorkerRunDoc } from "../src/docs.ts";
import type { RouterTicketDeps } from "../src/extensions/router.ts";
import { createRouterWorkerTool } from "../src/extensions/router-worker.ts";
import { requireTicketRecordInTx, workerForId } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCloseTicket,
  routerCreateTicket,
  routerSendTicket,
  startTicket,
  userCloseTicket,
  userDeleteTicket,
  waitFor,
} from "./project-fixture.ts";

test("Tickets create no Anchor tasks and Worker conversations are ownerless, evictable and isolated from Router abort", async (t) => {
  const workerGate = Promise.withResolvers<void>();
  let workerEntered = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.includes("SURVIVE_ROUTER_ABORT")) {
        workerEntered = true;
        await workerGate.promise;
        return reply("Worker survived Router abort.");
      }
      return reply("Router ack.");
    }, 30),
  });
  t.after(async () => {
    workerGate.resolve();
    await f.close();
  });
  const { project } = f;

  const emptyIds: TicketId[] = [];
  for (let i = 0; i < 12; i++) {
    emptyIds.push((await routerCreateTicket(project, { content: `# Empty ${i}\n` })).id);
  }
  for (const id of emptyIds) await userCloseTicket(project, id);
  for (const id of emptyIds) await userDeleteTicket(project, id);
  assert.equal((await project.tickets.list()).length, 0);
  await project.settled();
  assert.equal(await project.needsRecovery(), false);
  assert.equal(await project.canEvict(), true);

  const a = await startTicket(project, { title: "Alpha", prompt: "A work" });
  const a2 = await routerSendTicket(
    project,
    a.id,
    { kind: "start", profile: "Balanced", title: "Alpha2" },
    "A2 work",
  );
  await waitFor(() => isProjectQuiet(project), "workers quiet");

  for (const wid of [a.workerId, a2.workerId]) {
    const conv = await project.harness.commit(
      (tx) => tx.conversation(workerConversationId(wid)),
      context,
    );
    assert.ok(conv);
    assert.equal(conv.owner, undefined, "Worker conversation is ownerless");
  }
  const tasks = (await project.harness.inspect(context)).tasks;
  assert.ok(tasks.every((task) => task.record.kind !== "eevee.ticket-anchor"));
  assert.equal(tasks.length, 0);
  assert.equal(await project.canEvict(), true);

  const b = await startTicket(project, { title: "Beta", prompt: "B work" });
  await routerSendTicket(
    project,
    b.id,
    { kind: "send", workerId: b.workerId },
    "SURVIVE_ROUTER_ABORT",
  );
  await waitFor(() => workerEntered, "Worker model held");
  await project.router.send("Router running turn.");
  const root = await project.harness.conversation(ROOT_CONVERSATION_ID, context);
  assert.ok(root);
  await root.abort(context);

  assert.notEqual(
    (await project.harness.snapshot(LiveDoc, workerConversationId(b.workerId), context))?.run,
    undefined,
    "ordinary Worker run is not aborted by Router abort",
  );
  workerGate.resolve();
  await waitFor(async () => {
    const w = (await project.tickets.get(b.id)).workers.find((item) => item.id === b.workerId);
    return w?.reply?.summary === "Worker survived Router abort." && w.closedAt === undefined;
  }, "Worker completed original conversation after Router abort");

  const reopened = await f.restart();
  const restoredTasks = (await reopened.harness.inspect(context)).tasks;
  assert.ok(restoredTasks.every((task) => task.record.kind !== "eevee.ticket-anchor"));
  assert.equal(await reopened.tickets.workerTicket(a.workerId), a.id);

  await waitFor(() => isProjectQuiet(reopened), "Worker reply delivered before Ticket close");
  await routerCloseTicket(reopened, a.id);
  await routerCloseTicket(reopened, b.id);
  await userDeleteTicket(reopened, a.id);
  await userDeleteTicket(reopened, b.id);
  const afterDeleteRestart = await f.restart();
  assert.equal((await afterDeleteRestart.harness.inspect(context)).tasks.length, 0);
  assert.equal(await afterDeleteRestart.needsRecovery(), false);
});

test("Worker reverse lookup and agent access enforce two-way Ticket membership without Anchor", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("Ready."), 20) });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "Owner", prompt: "Go." });
  const b = await startTicket(p, { title: "Other", prompt: "Go B." });
  await waitFor(() => isProjectQuiet(p), "initial replies");

  const ref = { kind: "worker" as const, ticketId: a.id, workerId: a.workerId };
  const listed = await p.agents.entries(ref, { order: "ascending" }, 5);
  assert.ok(listed.items.length > 0);
  assert.ok(
    listed.items.every((entry) => entry.conversationId === workerConversationId(a.workerId)),
  );

  await p.harness.commit(async (tx) => {
    (await tx.doc(WorkerRunDoc, workerConversationId(a.workerId))).ticketId = b.id;
  }, context);
  const missing = { code: "ticket_not_found" };
  await assert.rejects(p.agents.entries(ref, {}, 10), missing);
  await assert.rejects(p.agents.watch(ref), missing);
  await assert.rejects(p.backgroundTasks.list(ref), missing);
  await assert.rejects(
    routerSendTicket(p, a.id, { kind: "send", workerId: a.workerId }, "Wrong membership"),
    missing,
  );
  assert.equal(await workerForId(p.harness, a.workerId, context), undefined);

  await p.harness.commit(async (tx) => {
    (await tx.doc(WorkerRunDoc, workerConversationId(a.workerId))).ticketId = a.id;
    const recordB = await requireTicketRecordInTx(tx, b.id);
    assert.ok(recordB.workerIds.includes(b.workerId));
    recordB.workerIds = recordB.workerIds.filter((id) => id !== b.workerId);
    (await requireTicketRecordInTx(tx, a.id)).workerIds.push(b.workerId);
  }, context);
  await assert.rejects(
    p.agents.entries({ kind: "worker", ticketId: a.id, workerId: b.workerId }, {}, 10),
    missing,
  );
  await assert.rejects(
    p.agents.entries({ kind: "worker", ticketId: b.id, workerId: b.workerId }, {}, 10),
    missing,
  );
});

test("same taskId replay deduplicates beyond the removed 200-entry window", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const { project } = f;
  const { id } = await routerCreateTicket(project, { content: "# Ring\n" });
  const first = await routerSendTicket(
    project,
    id,
    { kind: "start", profile: "Balanced", title: "First" },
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

  const mismatch = { code: "idempotency_mismatch" };
  await assert.rejects(
    routerSendTicket(
      project,
      id,
      { kind: "start", profile: "Balanced", title: "Changed title" },
      "Initial prompt",
      500_000,
    ),
    mismatch,
  );
  await assert.rejects(
    routerSendTicket(
      project,
      id,
      { kind: "start", profile: "Balanced", title: "First" },
      "Different prompt that must not run",
      500_000,
    ),
    mismatch,
  );
  await assert.rejects(
    routerSendTicket(
      project,
      id,
      { kind: "send", workerId: first.workerId },
      "Initial prompt",
      500_000,
    ),
    mismatch,
  );
  const replay = await routerSendTicket(
    project,
    id,
    { kind: "start", profile: "Balanced", title: "First" },
    "Initial prompt",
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

test("worker start tool replay delegates taskId deduplication without api.memo", async () => {
  const results = new Map<number, Awaited<ReturnType<RouterTicketDeps["send"]>>>();
  const taskIds: number[] = [];
  const send: RouterTicketDeps["send"] = async (ticketId, _target, _content, taskId) => {
    taskIds.push(taskId);
    const existing = results.get(taskId);
    if (existing) return existing;
    const sent = {
      ticket: {
        id: ticketId,
        content: "# Memo\n",
        revision: 1,
        contentUpdatedAt: 1,
        workers: [],
        activeTasks: 0,
        failedTasks: 0,
        createdAt: 1,
        updatedAt: 1,
      },
      workerId: WorkerId.from(42),
    };
    results.set(taskId, sent);
    return sent;
  };
  const tool = createRouterWorkerTool({
    send,
    closeWorker: (() => Promise.reject(new Error("unused"))) as RouterTicketDeps["closeWorker"],
  });
  const api = {
    taskId: 77,
    memo: () => {
      throw new Error("worker tool must not use api.memo for dispatch replay");
    },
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
  assert.deepEqual(taskIds, [77, 77]);
  assert.deepEqual(replay, first);
});
