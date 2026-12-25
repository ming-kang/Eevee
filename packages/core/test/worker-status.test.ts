import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { TaskRecordDoc } from "@eevee/agent";
import {
  applyProjectChange,
  BackgroundTaskId,
  type ProjectChange,
  type ProjectState,
  type TicketId,
} from "@eevee/protocol";
import { AgentInputQueueDoc, WorkerRunDoc } from "../src/docs.ts";
import type { ProjectHandle } from "../src/index.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  waitFor,
} from "./project-fixture.ts";

type StatusProject = Pick<
  ProjectHandle,
  "tickets" | "settled" | "snapshot" | "subscribeEvents" | "harness"
>;

type StatusTracker = {
  readonly project: StatusProject;
  readonly initial: ProjectState;
  readonly changes: ProjectChange[];
};

async function trackStatusProject(t: TestContext, project: StatusProject): Promise<StatusTracker> {
  await project.settled();
  const changes: ProjectChange[] = [];
  t.after(project.subscribeEvents({ change: (change) => changes.push(change) }));
  const initial = await project.snapshot();
  return { project, initial, changes };
}

test("streaming Worker output does not repeat unchanged Ticket updates", async (t) => {
  const hold = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      if (last && messageText(last).endsWith("Hold here")) {
        entered.resolve();
        await hold.promise;
      }
      return reply("Done.");
    }),
  });
  t.after(async () => {
    hold.resolve();
    await f.close();
  });
  const p = f.project;
  const created = await routerCreateTicket(p, { content: "# Stream\n" });
  const { workerId } = await routerSendTicket(
    p,
    created.id,
    { kind: "start", title: "Stream" },
    "Hold here",
  );
  assert.ok(workerId);
  await entered.promise;
  const conversationId = workerConversationId(workerId);
  const { changes } = await trackStatusProject(t, p);

  for (let turn = 0; turn < 3; turn++)
    await p.harness.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, conversationId);
      assert.ok(live.run);
      live.run.turns++;
    }, BACKGROUND_CONTEXT);
  await p.settled();
  assert.equal(changes.length, 0);

  const taskId = BackgroundTaskId.from(9);
  const writeTask = (status: "queued" | "running", lastOutputAt?: number) =>
    p.harness.commit(async (tx) => {
      const initial = { id: taskId, command: "serve", status, startedAt: 1 };
      const record = await tx.doc(TaskRecordDoc, conversationId, taskId, initial);
      record.status = status;
      if (lastOutputAt !== undefined) record.lastOutputAt = lastOutputAt;
    }, BACKGROUND_CONTEXT);
  await writeTask("queued");
  await waitFor(() => changes.length === 1, "queued task refreshes its Ticket");
  await writeTask("running");
  await waitFor(() => changes.length === 2, "started task refreshes its Ticket");
  await writeTask("running", 2);
  await p.settled();
  assert.equal(changes.length, 2);
  assert.ok(changes.every((change) => change.tickets[0]?.id === created.id));

  hold.resolve();
  await waitFor(
    () => changes.some((change) => change.tickets[0]?.activity === "idle"),
    "the finished run still updates the Ticket",
  );
});

async function assertStatusParity(tracker: StatusTracker, ticketId: TicketId) {
  await tracker.project.settled();
  const snapshot = await tracker.project.snapshot();
  await waitFor(
    () => (tracker.changes.at(-1)?.seq ?? tracker.initial.seq) >= snapshot.seq,
    "project change feed",
  );
  const applied = tracker.changes.filter(
    (change) => change.seq > tracker.initial.seq && change.seq <= snapshot.seq,
  );
  let expectedSeq = tracker.initial.seq;
  for (const change of applied) {
    assert.equal(change.previousSeq, expectedSeq);
    expectedSeq = change.seq;
  }
  assert.equal(expectedSeq, snapshot.seq);
  const projected = applied.reduce(applyProjectChange, tracker.initial);
  const snapshotTicket = snapshot.tickets.find((ticket) => ticket.id === ticketId);
  const projectedTicket = projected.tickets.find((ticket) => ticket.id === ticketId);
  assert.deepEqual(projectedTicket, snapshotTicket);
  return { projectedTicket, snapshotTicket };
}

async function workerActivities(project: StatusProject, ticketId: TicketId) {
  const ticket = await project.tickets.get(ticketId);
  return ticket.workers.map((worker) => worker.activity);
}

async function runDocState(
  project: StatusProject,
  workerId: Parameters<typeof workerConversationId>[0],
) {
  return project.harness.snapshot(WorkerRunDoc, workerConversationId(workerId), BACKGROUND_CONTEXT);
}

test("queued Worker activity is running when steered, runs, then settles to idle without closing", async (t) => {
  const gate = Promise.withResolvers<void>();
  let started = false;
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ")) return reply("Noted.");
      if (ctx.messages.some((m) => m.role === "user" && messageText(m).endsWith("Hold here."))) {
        started = true;
        await gate.promise;
        return reply("Hold done.");
      }
      return reply("Ack.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const project = f.project;
  const tracker = await trackStatusProject(t, project);
  const ticket = await routerCreateTicket(project, { content: "# Statuses\n" });
  const receipt = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Queued" },
    "Hold here.",
  );
  assert.deepEqual(await workerActivities(project, ticket.id), ["queued"]);
  assert.equal(
    ((await project.harness.snapshot(AgentInputQueueDoc, BACKGROUND_CONTEXT))?.items ?? []).some(
      (item) => item.conversationId === workerConversationId(receipt.workerId),
    ),
    true,
  );
  const q1 = await assertStatusParity(tracker, ticket.id);
  assert.equal(q1.snapshotTicket?.activity, "running");

  await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", workerId: receipt.workerId },
    "Extra guidance.",
  );
  assert.deepEqual(await workerActivities(project, ticket.id), ["queued"]);
  await assertStatusParity(tracker, ticket.id);

  f.config.update((current) => ({
    ...current,
    limits: { ...current.limits, maxActiveWorkers: 1 },
  }));
  await project.configApplied();
  await waitFor(() => started, "queued Worker admitted");
  assert.deepEqual(await workerActivities(project, ticket.id), ["running"]);
  assert.equal(
    ((await project.harness.snapshot(AgentInputQueueDoc, BACKGROUND_CONTEXT))?.items ?? []).filter(
      (item) => item.conversationId === workerConversationId(receipt.workerId),
    ).length,
    0,
  );
  await assertStatusParity(tracker, ticket.id);

  gate.resolve();
  await waitFor(() => isProjectQuiet(project), "Worker reply");
  const workerEntries = (
    await project.tickets.entries(ticket.id, receipt.workerId, { order: "ascending" }, 100)
  ).items;
  assert.ok(
    workerEntries.some((e) =>
      e.model?.some((m) => m.role === "user" && messageText(m).includes("Extra guidance.")),
    ),
    "queued extra guidance reached Worker context",
  );
  assert.deepEqual(await workerActivities(project, ticket.id), ["idle"]);
  const ended = await assertStatusParity(tracker, ticket.id);
  assert.equal(ended.snapshotTicket?.activity, "idle");
  assert.equal(ended.snapshotTicket?.closedAt, undefined);
});

test("a question-sleeping Worker runs again when the Router replies and closes only explicitly", async (t) => {
  const gate = Promise.withResolvers<void>();
  let resumed = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Resume work.")) {
        resumed = true;
        await gate.promise;
        return reply("Resumed done.");
      }
      if (text.endsWith("Ask first."))
        return reply([call("ask_router", { question: "Which way?" })], { stopReason: "toolUse" });
      return reply(text.startsWith("[Worker ") ? "Noted." : "Ack.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const project = f.project;
  const tracker = await trackStatusProject(t, project);
  const ticket = await routerCreateTicket(project, { content: "# Waiting\n" });
  const receipt = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Asker" },
    "Ask first.",
  );
  await waitFor(
    async () => (await runDocState(project, receipt.workerId))?.question !== undefined,
    "question pending",
  );
  await waitFor(
    async () =>
      JSON.stringify(await workerActivities(project, ticket.id)) === JSON.stringify(["waiting"]),
    "question activity waiting",
  );
  assert.deepEqual(await workerActivities(project, ticket.id), ["waiting"]);
  await assertStatusParity(tracker, ticket.id);

  await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", workerId: receipt.workerId },
    "Resume work.",
  );
  await waitFor(() => resumed, "Worker resumed by Router reply");
  assert.deepEqual(await workerActivities(project, ticket.id), ["running"]);
  assert.equal((await runDocState(project, receipt.workerId))?.question, undefined);
  await assertStatusParity(tracker, ticket.id);

  gate.resolve();
  await waitFor(() => isProjectQuiet(project), "Worker reply");
  assert.deepEqual(await workerActivities(project, ticket.id), ["idle"]);
  const ended = await assertStatusParity(tracker, ticket.id);
  assert.equal(ended.snapshotTicket?.activity, "idle");

  await project.tickets.closeWorker(ticket.id, receipt.workerId);
  assert.deepEqual(await workerActivities(project, ticket.id), ["closed"]);
  const closedRow = await assertStatusParity(tracker, ticket.id);
  assert.equal(
    closedRow.snapshotTicket?.activity,
    undefined,
    "open Ticket with no open Workers omits activity",
  );
  assert.equal((await project.tickets.get(ticket.id)).closedAt, undefined);
});

test("two question-sleeping Workers keep their own question state until the Router answers each", async (t) => {
  const gateA = Promise.withResolvers<void>();
  const gateB = Promise.withResolvers<void>();
  let resumedA = false;
  let resumedB = false;
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 2 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Answer A.")) {
        resumedA = true;
        await gateA.promise;
        return reply("Done A.");
      }
      if (text.endsWith("Answer B.")) {
        resumedB = true;
        await gateB.promise;
        return reply("Done B.");
      }
      if (text.endsWith("Ask A."))
        return reply([call("ask_router", { question: "Question A?" })], { stopReason: "toolUse" });
      if (text.endsWith("Ask B."))
        return reply([call("ask_router", { question: "Question B?" })], { stopReason: "toolUse" });
      return reply(text.startsWith("[Worker ") ? "Noted." : "Ack.");
    }),
  });
  t.after(async () => {
    gateA.resolve();
    gateB.resolve();
    await f.close();
  });
  const project = f.project;
  const tracker = await trackStatusProject(t, project);
  const ticket = await routerCreateTicket(project, { content: "# Both waiting\n" });
  const a = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Asker A" },
    "Ask A.",
  );
  const b = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Asker B" },
    "Ask B.",
  );
  await waitFor(
    async () =>
      (await runDocState(project, a.workerId))?.question !== undefined &&
      (await runDocState(project, b.workerId))?.question !== undefined,
    "both questions pending",
  );
  await assertStatusParity(tracker, ticket.id);

  await routerSendTicket(project, ticket.id, { kind: "send", workerId: a.workerId }, "Answer A.");
  await waitFor(() => resumedA, "Worker A resumed");
  assert.equal((await runDocState(project, a.workerId))?.question, undefined);
  assert.notEqual((await runDocState(project, b.workerId))?.question, undefined);
  assert.deepEqual(await workerActivities(project, ticket.id), ["running", "waiting"]);
  await assertStatusParity(tracker, ticket.id);

  await routerSendTicket(project, ticket.id, { kind: "send", workerId: b.workerId }, "Answer B.");
  await waitFor(() => resumedB, "Worker B resumed");
  gateA.resolve();
  gateB.resolve();
  await waitFor(() => isProjectQuiet(project), "both replies");
  assert.deepEqual(await workerActivities(project, ticket.id), ["idle", "idle"]);
  await assertStatusParity(tracker, ticket.id);
});

test("a question-sleeping Worker runs again when answered right after a restart", async (t) => {
  const gate = Promise.withResolvers<void>();
  let resumed = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Resume work.")) {
        resumed = true;
        await gate.promise;
        return reply("Resumed done.");
      }
      if (text.endsWith("Ask first."))
        return reply([call("ask_router", { question: "Which way?" })], { stopReason: "toolUse" });
      return reply(text.startsWith("[Worker ") ? "Noted." : "Ack.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const ticket = await routerCreateTicket(f.project, { content: "# Waiting restart\n" });
  const receipt = await routerSendTicket(
    f.project,
    ticket.id,
    { kind: "start", title: "Asker" },
    "Ask first.",
  );
  await waitFor(
    async () => (await runDocState(f.project, receipt.workerId))?.question !== undefined,
    "question pending",
  );
  const reopened = await f.restart();
  const tracker = await trackStatusProject(t, reopened);
  assert.equal(tracker.initial.tickets.find((item) => item.id === ticket.id)?.activity, "idle");
  await routerSendTicket(
    reopened,
    ticket.id,
    { kind: "send", workerId: receipt.workerId },
    "Resume work.",
  );
  await waitFor(() => resumed, "Worker resumed after restart", 4_000);
  assert.deepEqual(await workerActivities(reopened, ticket.id), ["running"]);
  await assertStatusParity(tracker, ticket.id);
  gate.resolve();
  await waitFor(() => isProjectQuiet(reopened), "Worker reply");
  assert.deepEqual(await workerActivities(reopened, ticket.id), ["idle"]);
  await assertStatusParity(tracker, ticket.id);
});

test("mixed running, question-sleeping and queued Workers show derived running activity in one snapshot", async (t) => {
  const gate = Promise.withResolvers<void>();
  let held = false;
  let resumed = false;
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Hold mixed.")) {
        held = true;
        await gate.promise;
        return reply("Held done.");
      }
      if (text.endsWith("Mixed answer.")) resumed = true;
      if (text.endsWith("Ask mixed."))
        return reply([call("ask_router", { question: "Mixed question?" })], {
          stopReason: "toolUse",
        });
      return reply(text.startsWith("[Worker ") ? "Noted." : "Ack.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const project = f.project;
  const tracker = await trackStatusProject(t, project);
  const ticket = await routerCreateTicket(project, { content: "# Mixed activities\n" });

  const asker = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Asker" },
    "Ask mixed.",
  );
  await waitFor(
    async () => (await runDocState(project, asker.workerId))?.question !== undefined,
    "question pending",
  );
  await routerSendTicket(project, ticket.id, { kind: "start", title: "Held" }, "Hold mixed.");
  await waitFor(() => held, "Worker runs while first waits on ask_router");
  const queued = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Queued" },
    "Queued work.",
  );
  await waitFor(
    async () =>
      ((await project.harness.snapshot(AgentInputQueueDoc, BACKGROUND_CONTEXT))?.items ?? []).some(
        (item) => item.conversationId === workerConversationId(queued.workerId),
      ),
    "third Worker queued",
  );
  await waitFor(
    async () =>
      JSON.stringify(await workerActivities(project, ticket.id)) ===
      JSON.stringify(["waiting", "running", "queued"]),
    "five-state mixed activities",
  );
  assert.deepEqual(await workerActivities(project, ticket.id), ["waiting", "running", "queued"]);
  const mixed = await assertStatusParity(tracker, ticket.id);
  assert.equal(mixed.snapshotTicket?.activity, "running");

  gate.resolve();
  await waitFor(
    async () =>
      JSON.stringify(await workerActivities(project, ticket.id)) ===
      JSON.stringify(["waiting", "idle", "idle"]),
    "held and queued Workers finished while unanswered question Worker still sleeps",
  );
  assert.equal(resumed, false, "unanswered question is not auto-resumed by slot availability");

  await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", workerId: asker.workerId },
    "Mixed answer.",
  );
  await waitFor(
    async () => resumed && (await isProjectQuiet(project)),
    "answered Worker resumed and all idle",
  );
  assert.deepEqual(await workerActivities(project, ticket.id), ["idle", "idle", "idle"]);
  const idleRow = await assertStatusParity(tracker, ticket.id);
  assert.equal(idleRow.snapshotTicket?.activity, "idle");
});

test("question Worker with no live run is queued on send and resumes", async (t) => {
  const gate = Promise.withResolvers<void>();
  let resumed = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Resume work.")) {
        resumed = true;
        await gate.promise;
        return reply("Resumed done.");
      }
      if (text.endsWith("Ask first."))
        return reply([call("ask_router", { question: "Which way?" })], { stopReason: "toolUse" });
      return reply(text.startsWith("[Worker ") ? "Noted." : "Ack.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const project = f.project;
  const tracker = await trackStatusProject(t, project);
  const ticket = await routerCreateTicket(project, { content: "# Waiting no live run\n" });
  const receipt = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Asker" },
    "Ask first.",
  );
  await waitFor(
    async () => (await runDocState(project, receipt.workerId))?.question !== undefined,
    "question pending",
  );
  await project.harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, workerConversationId(receipt.workerId));
    delete live.run;
  }, BACKGROUND_CONTEXT);
  await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", workerId: receipt.workerId },
    "Resume work.",
  );
  await waitFor(() => resumed, "Worker resumed after queued reply", 4_000);
  assert.ok((await workerActivities(project, ticket.id))[0] !== "closed");
  await assertStatusParity(tracker, ticket.id);
  gate.resolve();
  await waitFor(() => isProjectQuiet(project), "Worker reply");
  assert.deepEqual(await workerActivities(project, ticket.id), ["idle"]);
  await assertStatusParity(tracker, ticket.id);
});

test("closing a queued Worker shows closed in snapshot and subscribed patches while Ticket stays open", async (t) => {
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses(() => reply("Ack.")),
  });
  t.after(() => f.close());
  const project = f.project;
  const tracker = await trackStatusProject(t, project);
  const ticket = await routerCreateTicket(project, { content: "# Close queued\n" });
  const receipt = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Queued" },
    "Work.",
  );
  assert.deepEqual(await workerActivities(project, ticket.id), ["queued"]);
  const { ticket: closed } = await project.tickets.closeWorker(ticket.id, receipt.workerId);
  assert.ok(closed.workers[0]?.closedAt !== undefined);
  assert.equal(closed.closedAt, undefined);
  assert.deepEqual(await workerActivities(project, ticket.id), ["closed"]);
  const ended = await assertStatusParity(tracker, ticket.id);
  assert.equal(ended.snapshotTicket?.activity, undefined);
  assert.equal(ended.snapshotTicket?.closedAt, undefined);
});
