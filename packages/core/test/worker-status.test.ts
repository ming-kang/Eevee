import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { createBackgroundShellTask } from "@eevee/agent";
import { deepEqualJson, type ProjectState, type TicketId } from "@eevee/protocol";
import { pendingQuestionOf } from "../src/agent-state.ts";
import { AgentScheduleDoc } from "../src/docs.ts";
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
  "tickets" | "settled" | "snapshot" | "subscribe" | "harness"
>;

type StatusTracker = {
  readonly project: StatusProject;
  readonly initial: ProjectState;
  readonly snapshots: ProjectState[];
};

async function trackStatusProject(t: TestContext, project: StatusProject): Promise<StatusTracker> {
  await project.settled();
  const initial = await project.snapshot();
  const snapshots: ProjectState[] = [];
  t.after(project.subscribe((state) => snapshots.push(state)));
  return { project, initial, snapshots };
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
  const { snapshots } = await trackStatusProject(t, p);

  for (let turn = 0; turn < 3; turn++)
    await p.harness.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, conversationId);
      assert.ok(live.run);
      live.run.turns++;
    }, BACKGROUND_CONTEXT);
  await p.settled();
  assert.equal(snapshots.length, 1);

  const beforeTask = snapshots.length;
  const taskId = await p.harness.commit(
    (tx) =>
      tx.createTask(
        createBackgroundShellTask(),
        {
          command: `${JSON.stringify(process.execPath)} -e 'setInterval(()=>{},1000)'`,
          shell: "bash",
        },
        { ownership: { kind: "conversation" }, conversationId, background: true },
      ),
    BACKGROUND_CONTEXT,
  );
  await waitFor(() => snapshots.length > beforeTask, "task start refreshes its Ticket");
  await waitFor(
    async () =>
      (await p.tickets.get(created.id)).activeTasks === 1 &&
      snapshots.at(-1)?.tickets[0]?.activeTasks === 1,
    "active task counted on the Ticket",
  );
  assert.ok(snapshots.slice(1).every((state) => state.tickets[0]?.id === created.id));
  await p.harness.abortTask(taskId, BACKGROUND_CONTEXT);
  await p.harness.waitForTask(taskId, BACKGROUND_CONTEXT);

  hold.resolve();
  await waitFor(
    () => snapshots.some((state) => state.tickets[0]?.activity === "idle"),
    "the finished run still updates the Ticket",
  );
});

async function assertStatusParity(tracker: StatusTracker, ticketId: TicketId) {
  await tracker.project.settled();
  const snapshot = await tracker.project.snapshot();
  await waitFor(
    () => tracker.snapshots.at(-1)?.seq === snapshot.seq,
    "project state feed catches up",
  );
  assert.ok(tracker.snapshots.length >= 1);
  assert.deepEqual(tracker.snapshots.at(-1), snapshot);
  const snapshotTicket = snapshot.tickets.find((ticket) => ticket.id === ticketId);
  const notifiedTicket = tracker.snapshots.at(-1)?.tickets.find((ticket) => ticket.id === ticketId);
  assert.ok(deepEqualJson(notifiedTicket, snapshotTicket));
  return { projectedTicket: notifiedTicket, snapshotTicket };
}

async function workerActivities(project: StatusProject, ticketId: TicketId) {
  const ticket = await project.tickets.get(ticketId);
  return ticket.workers.map((worker) => worker.activity);
}

async function pendingQuestion(
  project: StatusProject,
  workerId: Parameters<typeof workerConversationId>[0],
) {
  const live = await project.harness.snapshot(
    LiveDoc,
    workerConversationId(workerId),
    BACKGROUND_CONTEXT,
  );
  return pendingQuestionOf(live);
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
    ((await project.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.items ?? []).some(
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
    ((await project.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.items ?? []).filter(
      (item) => item.conversationId === workerConversationId(receipt.workerId),
    ).length,
    0,
  );
  await assertStatusParity(tracker, ticket.id);

  gate.resolve();
  await waitFor(() => isProjectQuiet(project), "Worker reply");
  const workerEntries = (
    await project.agents.entries(
      { kind: "worker", ticketId: ticket.id, workerId: receipt.workerId },
      { order: "ascending" },
      100,
    )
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
    async () => (await pendingQuestion(project, receipt.workerId)) !== undefined,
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
  assert.equal(await pendingQuestion(project, receipt.workerId), undefined);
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
      (await pendingQuestion(project, a.workerId)) !== undefined &&
      (await pendingQuestion(project, b.workerId)) !== undefined,
    "both questions pending",
  );
  await assertStatusParity(tracker, ticket.id);

  await routerSendTicket(project, ticket.id, { kind: "send", workerId: a.workerId }, "Answer A.");
  await waitFor(() => resumedA, "Worker A resumed");
  assert.equal(await pendingQuestion(project, a.workerId), undefined);
  assert.notEqual(await pendingQuestion(project, b.workerId), undefined);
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

test("two queued question answers share one slot even while Pi is waking the first tool", async (t) => {
  const gate = Promise.withResolvers<void>();
  const resumed: string[] = [];
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Ask."))
        return reply([call("ask_router", { question: "Which one?" })], { stopReason: "toolUse" });
      if (last?.role === "toolResult") {
        resumed.push(text);
        await gate.promise;
      }
      return reply("Noted.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const ticket = await routerCreateTicket(p, { content: "# Questions" });
  for (const title of ["A", "B"])
    await routerSendTicket(p, ticket.id, { kind: "start", title }, "Ask.");
  await waitFor(
    async () => (await workerActivities(p, ticket.id)).join() === "waiting,waiting",
    "both Workers parked",
  );
  const setLimit = async (maxActiveWorkers: number) => {
    f.config.update((c) => ({ ...c, limits: { ...c.limits, maxActiveWorkers } }));
    await p.configApplied();
  };
  await setLimit(0);
  for (const { id, title } of (await p.tickets.get(ticket.id)).workers) {
    await routerSendTicket(p, ticket.id, { kind: "send", workerId: id }, title);
  }
  await p.settled();
  assert.deepEqual(resumed, []);
  await setLimit(1);
  await waitFor(() => resumed.length > 0, "first Worker resumed");
  await p.settled();
  assert.deepEqual(await workerActivities(p, ticket.id), ["running", "waiting"]);
  assert.deepEqual(resumed, ["A"]);
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "both Workers completed");
  assert.deepEqual(resumed, ["A", "B"]);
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
    async () => (await pendingQuestion(f.project, receipt.workerId)) !== undefined,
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
    async () => (await pendingQuestion(project, asker.workerId)) !== undefined,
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
      ((await project.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.items ?? []).some(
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
    async () => (await pendingQuestion(project, receipt.workerId)) !== undefined,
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
