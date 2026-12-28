import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { createBackgroundShellTask } from "@eevee/agent";
import { deepEqualJson, type ProjectState, type TicketId } from "@eevee/protocol";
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
    { kind: "start", profile: "Balanced", title: "Stream" },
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
    { kind: "start", profile: "Balanced", title: "Queued" },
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

test("an idle Worker runs again when steered and closes only explicitly", async (t) => {
  const gate = Promise.withResolvers<void>();
  let resumed = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ")) return reply("Noted.");
      if (text.endsWith("Resume work.")) {
        resumed = true;
        await gate.promise;
        return reply("Resumed done.");
      }
      if (text.endsWith("Initial idle.")) return reply("Idle ready.");
      return reply("Ack.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const project = f.project;
  const tracker = await trackStatusProject(t, project);
  const ticket = await routerCreateTicket(project, { content: "# Idle follow-up\n" });
  const receipt = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "Worker" },
    "Initial idle.",
  );
  await waitFor(() => isProjectQuiet(project), "initial reply idle");
  assert.deepEqual(await workerActivities(project, ticket.id), ["idle"]);

  await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", workerId: receipt.workerId },
    "Resume work.",
  );
  await waitFor(() => resumed, "Worker resumed by Router message");
  assert.deepEqual(await workerActivities(project, ticket.id), ["running"]);
  await assertStatusParity(tracker, ticket.id);

  gate.resolve();
  await waitFor(() => isProjectQuiet(project), "Worker reply");
  assert.deepEqual(await workerActivities(project, ticket.id), ["idle"]);
  const ended = await assertStatusParity(tracker, ticket.id);
  assert.equal(ended.snapshotTicket?.activity, "idle");
  assert.equal(ended.snapshotTicket?.closedAt, undefined);

  await project.tickets.closeWorker(ticket.id, receipt.workerId);
  assert.deepEqual(await workerActivities(project, ticket.id), ["closed"]);
  const closedRow = await assertStatusParity(tracker, ticket.id);
  assert.equal(closedRow.snapshotTicket?.activity, undefined);
  assert.equal((await project.tickets.get(ticket.id)).closedAt, undefined);
});

test("two idle Workers resume independently with their own live status", async (t) => {
  const gateA = Promise.withResolvers<void>();
  const gateB = Promise.withResolvers<void>();
  let resumedA = false;
  let resumedB = false;
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 2 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ")) return reply("Noted.");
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
      if (text.endsWith("Init A.")) return reply("Ready A.");
      if (text.endsWith("Init B.")) return reply("Ready B.");
      return reply("Ack.");
    }),
  });
  t.after(async () => {
    gateA.resolve();
    gateB.resolve();
    await f.close();
  });
  const project = f.project;
  const tracker = await trackStatusProject(t, project);
  const ticket = await routerCreateTicket(project, { content: "# Independent\n" });
  const a = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "A" },
    "Init A.",
  );
  const b = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "B" },
    "Init B.",
  );
  await waitFor(() => isProjectQuiet(project), "both initial replies idle");
  assert.deepEqual(await workerActivities(project, ticket.id), ["idle", "idle"]);

  await routerSendTicket(project, ticket.id, { kind: "send", workerId: a.workerId }, "Answer A.");
  await waitFor(() => resumedA, "Worker A resumed");
  assert.deepEqual(await workerActivities(project, ticket.id), ["running", "idle"]);
  await assertStatusParity(tracker, ticket.id);

  await routerSendTicket(project, ticket.id, { kind: "send", workerId: b.workerId }, "Answer B.");
  await waitFor(() => resumedB, "Worker B resumed");
  assert.deepEqual(await workerActivities(project, ticket.id), ["running", "running"]);
  await assertStatusParity(tracker, ticket.id);
  gateA.resolve();
  gateB.resolve();
  await waitFor(() => isProjectQuiet(project), "both replies");
  assert.deepEqual(await workerActivities(project, ticket.id), ["idle", "idle"]);
  await assertStatusParity(tracker, ticket.id);
});

test("two idle follow-ups share one slot and report running then queued", async (t) => {
  const gate = Promise.withResolvers<void>();
  const started: string[] = [];
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ")) return reply("Noted.");
      const follow = /Follow ([AB])$/.exec(text)?.[1];
      if (follow) {
        started.push(follow);
        if (follow === "A") await gate.promise;
        return reply(`Done ${follow}.`);
      }
      return reply("Initial done.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const ticket = await routerCreateTicket(p, { content: "# One slot" });
  for (const title of ["A", "B"])
    await routerSendTicket(
      p,
      ticket.id,
      { kind: "start", profile: "Balanced", title },
      `Initial ${title}`,
    );
  await waitFor(() => isProjectQuiet(p), "both initial runs idle");
  assert.deepEqual(await workerActivities(p, ticket.id), ["idle", "idle"]);
  const setLimit = async (maxActiveWorkers: number) => {
    f.config.update((c) => ({ ...c, limits: { ...c.limits, maxActiveWorkers } }));
    await p.configApplied();
  };
  await setLimit(0);
  const workers = (await p.tickets.get(ticket.id)).workers;
  for (const [index, worker] of workers.entries()) {
    await routerSendTicket(
      p,
      ticket.id,
      { kind: "send", workerId: worker.id },
      `Follow ${index === 0 ? "A" : "B"}`,
    );
  }
  await p.settled();
  assert.deepEqual(await workerActivities(p, ticket.id), ["queued", "queued"]);
  assert.deepEqual(started, []);

  await setLimit(1);
  await waitFor(
    async () =>
      started.length === 1 &&
      JSON.stringify(await workerActivities(p, ticket.id)) ===
        JSON.stringify(["running", "queued"]),
    "first follow-up running and second queued",
  );
  assert.deepEqual(started, ["A"]);
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "both follow-ups completed");
  assert.deepEqual(await workerActivities(p, ticket.id), ["idle", "idle"]);
  assert.deepEqual(started, ["A", "B"]);
});

test("an idle Worker follow-up runs right after a restart with status parity", async (t) => {
  const gate = Promise.withResolvers<void>();
  let resumed = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ")) return reply("Noted.");
      if (text.endsWith("Resume work.")) {
        resumed = true;
        await gate.promise;
        return reply("Resumed done.");
      }
      return reply("Initial ready.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const ticket = await routerCreateTicket(f.project, { content: "# Restart idle\n" });
  const receipt = await routerSendTicket(
    f.project,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "Worker" },
    "Initial work.",
  );
  await waitFor(() => isProjectQuiet(f.project), "initial idle before restart");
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

test("mixed running and queued Workers show derived running activity in one snapshot", async (t) => {
  const gateFirst = Promise.withResolvers<void>();
  const gateSecond = Promise.withResolvers<void>();
  let held = false;
  let secondHeld = false;
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ")) return reply("Noted.");
      if (text.endsWith("Hold first.")) {
        held = true;
        await gateFirst.promise;
        return reply("First done.");
      }
      if (text.endsWith("Hold second.")) {
        secondHeld = true;
        await gateSecond.promise;
        return reply("Second done.");
      }
      return reply("Noted.");
    }),
  });
  t.after(async () => {
    gateFirst.resolve();
    gateSecond.resolve();
    await f.close();
  });
  const project = f.project;
  const tracker = await trackStatusProject(t, project);
  const ticket = await routerCreateTicket(project, { content: "# Mixed activities\n" });

  const first = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "First" },
    "Hold first.",
  );
  await waitFor(() => held, "first Worker model held");
  const second = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "Second" },
    "Hold second.",
  );
  assert.ok(first.workerId !== second.workerId);
  await waitFor(
    async () =>
      JSON.stringify(await workerActivities(project, ticket.id)) ===
      JSON.stringify(["running", "queued"]),
    "running and queued activities",
  );
  const mixed = await assertStatusParity(tracker, ticket.id);
  assert.equal(mixed.snapshotTicket?.activity, "running");

  gateFirst.resolve();
  await waitFor(
    async () =>
      secondHeld &&
      JSON.stringify(await workerActivities(project, ticket.id)) ===
        JSON.stringify(["idle", "running"]),
    "second Worker runs after first finishes",
  );
  gateSecond.resolve();
  await waitFor(() => isProjectQuiet(project), "all Workers idle");
  assert.deepEqual(await workerActivities(project, ticket.id), ["idle", "idle"]);
  const idleRow = await assertStatusParity(tracker, ticket.id);
  assert.equal(idleRow.snapshotTicket?.activity, "idle");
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
    { kind: "start", profile: "Balanced", title: "Queued" },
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
