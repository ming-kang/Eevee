import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import {
  applyProjectChange,
  type ProjectChange,
  type ProjectState,
  type TicketId,
  ticketActivity,
} from "@eevee/protocol";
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

type PhaseProject = Pick<ProjectHandle, "tickets" | "settled" | "snapshot" | "subscribeEvents">;

type PhaseTracker = {
  readonly project: PhaseProject;
  readonly initial: ProjectState;
  readonly changes: ProjectChange[];
};

async function trackPhaseProject(t: TestContext, project: PhaseProject): Promise<PhaseTracker> {
  await project.settled();
  const changes: ProjectChange[] = [];
  t.after(project.subscribeEvents({ change: (change) => changes.push(change) }));
  const initial = await project.snapshot();
  return { project, initial, changes };
}

async function assertPhaseParity(tracker: PhaseTracker, ticketId: TicketId) {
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

async function storedPhases(project: PhaseProject, ticketId: TicketId) {
  const ticket = await project.tickets.get(ticketId);
  return ticket.workers.map((worker) => worker.phase);
}

test("queued Worker stays queued when steered, then runs and ends without a phase", async (t) => {
  const gate = Promise.withResolvers<void>();
  let started = false;
  let seen: string[] = [];
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ")) return reply("Noted.");
      if (ctx.messages.some((m) => m.role === "user" && messageText(m).endsWith("Hold phase."))) {
        started = true;
        seen = ctx.messages.filter((m) => m.role === "user").map(messageText);
        await gate.promise;
        return reply("Phase done.");
      }
      return reply("Ack.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const project = f.project;
  const tracker = await trackPhaseProject(t, project);
  const ticket = await routerCreateTicket(project, { title: "Phases" });
  const receipt = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Queued" },
    "Hold phase.",
  );
  assert.deepEqual(await storedPhases(project, ticket.id), ["queued"]);
  await assertPhaseParity(tracker, ticket.id);
  await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", workerId: receipt.workerId },
    "Extra guidance.",
  );
  assert.deepEqual(await storedPhases(project, ticket.id), ["queued"]);
  const queued = await assertPhaseParity(tracker, ticket.id);
  assert.equal(queued.snapshotTicket?.workerProgress?.[0]?.phase, "queued");

  f.config.update((current) => ({
    ...current,
    limits: { ...current.limits, maxActiveWorkers: 1 },
  }));
  await project.configApplied();
  await waitFor(() => started, "queued Worker admitted");
  assert.match(seen.join("\n"), /Extra guidance\./);
  assert.deepEqual(await storedPhases(project, ticket.id), [undefined]);
  const running = await assertPhaseParity(tracker, ticket.id);
  assert.equal(running.snapshotTicket?.workerProgress?.[0]?.phase, undefined);

  gate.resolve();
  await waitFor(() => isProjectQuiet(project), "Worker report");
  const done = await project.tickets.get(ticket.id);
  assert.deepEqual(
    done.workers.map((worker) => [worker.status, worker.phase]),
    [["review", undefined]],
  );
  const ended = await assertPhaseParity(tracker, ticket.id);
  assert.equal(ended.snapshotTicket?.workerProgress, undefined);
});

test("waiting Worker phase clears when the Router reply resumes it, and at the end", async (t) => {
  const gate = Promise.withResolvers<void>();
  let resumed = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Resume phase.")) {
        resumed = true;
        await gate.promise;
        return reply("Resumed done.");
      }
      if (text.endsWith("Ask phase."))
        return reply([call("ask_router", { question: "Which phase?" })], {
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
  const tracker = await trackPhaseProject(t, project);
  const ticket = await routerCreateTicket(project, { title: "Waiting" });
  const receipt = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Asker" },
    "Ask phase.",
  );
  await waitFor(
    async () => (await storedPhases(project, ticket.id))[0] === "waiting",
    "Worker waiting for Router",
  );
  const waiting = await assertPhaseParity(tracker, ticket.id);
  assert.equal(waiting.snapshotTicket?.workerProgress?.[0]?.phase, "waiting");

  await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", workerId: receipt.workerId },
    "Resume phase.",
  );
  await waitFor(() => resumed, "Worker resumed by Router reply");
  assert.deepEqual(await storedPhases(project, ticket.id), [undefined]);
  const running = await assertPhaseParity(tracker, ticket.id);
  assert.equal(running.snapshotTicket?.workerProgress?.[0]?.phase, undefined);

  gate.resolve();
  await waitFor(() => isProjectQuiet(project), "Worker report");
  assert.deepEqual(await storedPhases(project, ticket.id), [undefined]);
  const ended = await assertPhaseParity(tracker, ticket.id);
  assert.equal(ended.snapshotTicket?.workerProgress, undefined);
});

test("two waiting Workers keep independent phases until each Router reply resumes it", async (t) => {
  const gateA = Promise.withResolvers<void>();
  const gateB = Promise.withResolvers<void>();
  let resumedA = false;
  let resumedB = false;
  const f = await openTestProject({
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
        return reply([call("ask_router", { question: "Question A?" })], {
          stopReason: "toolUse",
        });
      if (text.endsWith("Ask B."))
        return reply([call("ask_router", { question: "Question B?" })], {
          stopReason: "toolUse",
        });
      return reply(text.startsWith("[Worker ") ? "Noted." : "Ack.");
    }),
  });
  t.after(async () => {
    gateA.resolve();
    gateB.resolve();
    await f.close();
  });
  const project = f.project;
  const tracker = await trackPhaseProject(t, project);
  const ticket = await routerCreateTicket(project, { title: "Both waiting" });
  const a = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Phase A" },
    "Ask A.",
  );
  const b = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Phase B" },
    "Ask B.",
  );
  await waitFor(
    async () => (await storedPhases(project, ticket.id)).every((phase) => phase === "waiting"),
    "both Workers waiting",
  );
  const waiting = await assertPhaseParity(tracker, ticket.id);
  assert.deepEqual(
    waiting.snapshotTicket?.workerProgress?.map((entry) => entry.phase),
    ["waiting", "waiting"],
  );

  await routerSendTicket(project, ticket.id, { kind: "send", workerId: a.workerId }, "Answer A.");
  await waitFor(() => resumedA, "Worker A resumed");
  assert.deepEqual(await storedPhases(project, ticket.id), [undefined, "waiting"]);
  const partial = await assertPhaseParity(tracker, ticket.id);
  assert.deepEqual(
    partial.snapshotTicket?.workerProgress?.map((entry) => [entry.dispatchNo, entry.phase]),
    [
      [a.dispatchNo, undefined],
      [b.dispatchNo, "waiting"],
    ],
  );

  await routerSendTicket(project, ticket.id, { kind: "send", workerId: b.workerId }, "Answer B.");
  await waitFor(() => resumedB, "Worker B resumed");
  assert.deepEqual(await storedPhases(project, ticket.id), [undefined, undefined]);
  await assertPhaseParity(tracker, ticket.id);

  gateA.resolve();
  gateB.resolve();
  await waitFor(() => isProjectQuiet(project), "both reports");
  const done = await project.tickets.get(ticket.id);
  assert.deepEqual(
    done.workers.map((worker) => worker.phase),
    [undefined, undefined],
  );
  const ended = await assertPhaseParity(tracker, ticket.id);
  assert.equal(ended.snapshotTicket?.workerProgress, undefined);
});

test("waiting Worker resumed immediately after restart clears its phase", async (t) => {
  const gate = Promise.withResolvers<void>();
  let resumed = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Resume phase.")) {
        resumed = true;
        await gate.promise;
        return reply("Resumed done.");
      }
      if (text.endsWith("Ask phase."))
        return reply([call("ask_router", { question: "Which phase?" })], {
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
  const ticket = await routerCreateTicket(project, { title: "Waiting restart" });
  const receipt = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Asker" },
    "Ask phase.",
  );
  await waitFor(
    async () => (await storedPhases(project, ticket.id))[0] === "waiting",
    "Worker waiting for Router",
  );
  const reopened = await f.restart();
  const tracker = await trackPhaseProject(t, reopened);
  assert.equal(
    tracker.initial.tickets.find((item) => item.id === ticket.id)?.workerProgress?.[0]?.phase,
    "waiting",
  );
  await routerSendTicket(
    reopened,
    ticket.id,
    { kind: "send", workerId: receipt.workerId },
    "Resume phase.",
  );
  await waitFor(() => resumed, "Worker resumed after restart", 4_000);
  assert.deepEqual(await storedPhases(reopened, ticket.id), [undefined]);
  const running = await assertPhaseParity(tracker, ticket.id);
  assert.equal(running.snapshotTicket?.workerProgress?.[0]?.phase, undefined);
  gate.resolve();
  await waitFor(() => isProjectQuiet(reopened), "Worker report");
  const ended = await assertPhaseParity(tracker, ticket.id);
  assert.equal(ended.snapshotTicket?.workerProgress, undefined);
});

test("running, waiting and queued Workers expose independent phases in one snapshot", async (t) => {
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
  const tracker = await trackPhaseProject(t, project);
  const ticket = await routerCreateTicket(project, { title: "Mixed phases" });

  const asker = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Asker" },
    "Ask mixed.",
  );
  await waitFor(
    async () => (await storedPhases(project, ticket.id))[0] === "waiting",
    "first Worker waiting",
  );
  await routerSendTicket(project, ticket.id, { kind: "start", title: "Held" }, "Hold mixed.");
  await waitFor(() => held, "another Worker can run while the first waits for an answer");
  await routerSendTicket(project, ticket.id, { kind: "start", title: "Queued" }, "Queued work.");
  await waitFor(
    async () =>
      (await project.tickets.events(ticket.id)).events.some((e) => e.type === "run.queued"),
    "third Worker queued",
  );
  assert.deepEqual(await storedPhases(project, ticket.id), ["waiting", undefined, "queued"]);
  const mixed = await assertPhaseParity(tracker, ticket.id);
  assert.deepEqual(
    mixed.snapshotTicket?.workerProgress?.map((entry) => entry.phase),
    ["waiting", undefined, "queued"],
  );
  await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", workerId: asker.workerId },
    "Mixed answer.",
  );
  await waitFor(
    async () =>
      (await project.tickets.events(ticket.id)).events.some(
        (e) => e.type === "run.queued" && e.workerId === asker.workerId,
      ),
    "answered Worker waits for a free slot",
  );
  assert.deepEqual(await storedPhases(project, ticket.id), ["queued", undefined, "queued"]);
  assert.equal(resumed, false);
  gate.resolve();
  await waitFor(() => isProjectQuiet(project), "all Workers settled");
  assert.ok(resumed);
  assert.deepEqual(await storedPhases(project, ticket.id), [undefined, undefined, undefined]);
  const ended = await assertPhaseParity(tracker, ticket.id);
  assert.equal(ended.snapshotTicket?.workerProgress, undefined);
});

test("waiting Worker answered with no live run still resumes and clears its phase", async (t) => {
  const gate = Promise.withResolvers<void>();
  let resumed = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Resume phase.")) {
        resumed = true;
        await gate.promise;
        return reply("Resumed done.");
      }
      if (text.endsWith("Ask phase."))
        return reply([call("ask_router", { question: "Which phase?" })], {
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
  const tracker = await trackPhaseProject(t, project);
  const ticket = await routerCreateTicket(project, { title: "Waiting no live run" });
  const receipt = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Asker" },
    "Ask phase.",
  );
  await waitFor(
    async () => (await storedPhases(project, ticket.id))[0] === "waiting",
    "Worker waiting for Router",
  );
  await project.harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, workerConversationId(receipt.workerId));
    delete live.run;
  }, BACKGROUND_CONTEXT);
  await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", workerId: receipt.workerId },
    "Resume phase.",
  );
  await waitFor(() => resumed, "Worker resumed after queued reply", 4_000);
  assert.deepEqual(await storedPhases(project, ticket.id), [undefined]);
  const running = await assertPhaseParity(tracker, ticket.id);
  assert.equal(running.snapshotTicket?.workerProgress?.[0]?.phase, undefined);
  gate.resolve();
  await waitFor(() => isProjectQuiet(project), "Worker report");
  const ended = await assertPhaseParity(tracker, ticket.id);
  assert.equal(ended.snapshotTicket?.workerProgress, undefined);
});

test("stopping a queued Worker clears its phase in the snapshot and subscribed patches", async (t) => {
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses(() => reply("Ack.")),
  });
  t.after(() => f.close());
  const project = f.project;
  const tracker = await trackPhaseProject(t, project);
  const ticket = await routerCreateTicket(project, { title: "Stop queued" });
  const receipt = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Queued" },
    "Work.",
  );
  assert.deepEqual(await storedPhases(project, ticket.id), ["queued"]);
  const stopped = await project.tickets.stop(ticket.id, {
    status: "stopped",
    workerId: receipt.workerId,
  });
  assert.equal(ticketActivity(stopped), undefined);
  assert.equal(stopped.workers[0]?.status, "stopped");
  assert.deepEqual(await storedPhases(project, ticket.id), [undefined]);
  const ended = await assertPhaseParity(tracker, ticket.id);
  assert.equal(ended.snapshotTicket?.workerProgress, undefined);
  assert.equal((await project.tickets.result(ticket.id, receipt.workerId)).outcome, "stopped");
});
