import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { type ConversationId, LiveDoc } from "@earendil-works/pi-durable";
import { applyProjectChange, type ProjectChange, type ProjectState } from "@eevee/protocol";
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

type PhaseProject = {
  tickets: {
    get: (ticketId: string) => Promise<{
      status: string;
      workers: readonly { conversationId: number; n: number; phase?: string; status: string }[];
    }>;
    events: (ticketId: string) => Promise<{ events: readonly { type: string }[] }>;
    stop: (
      ticketId: string,
      input: { status: "stopped"; conversationId: number; run: number },
    ) => Promise<unknown>;
  };
  settled: () => Promise<void>;
  snapshot: () => Promise<ProjectState>;
  subscribeEvents: (listener: { change?: (change: ProjectChange) => void }) => () => void;
};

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

async function assertPhaseParity(tracker: PhaseTracker, ticketId: string) {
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
  assert.deepEqual(projectedTicket?.workerProgress, snapshotTicket?.workerProgress);
  assert.equal(projectedTicket?.status, snapshotTicket?.status);
  assert.deepEqual(projectedTicket, snapshotTicket);
  return { projectedTicket, snapshotTicket };
}

async function storedPhases(project: PhaseProject, ticketId: string) {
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
      if (text.startsWith("Ticket tk-")) return reply("Noted.");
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
    { kind: "send", conversationId: receipt.conversationId },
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
      return reply(text.startsWith("Ticket tk-") ? "Noted." : "Ack.");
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
    { kind: "send", conversationId: receipt.conversationId },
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
      return reply(text.startsWith("Ticket tk-") ? "Noted." : "Ack.");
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

  await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", conversationId: a.conversationId },
    "Answer A.",
  );
  await waitFor(() => resumedA, "Worker A resumed");
  assert.deepEqual(await storedPhases(project, ticket.id), [undefined, "waiting"]);
  const partial = await assertPhaseParity(tracker, ticket.id);
  assert.deepEqual(
    partial.snapshotTicket?.workerProgress?.map((entry) => [entry.run, entry.phase]),
    [
      [a.run, undefined],
      [b.run, "waiting"],
    ],
  );

  await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", conversationId: b.conversationId },
    "Answer B.",
  );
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
      return reply(text.startsWith("Ticket tk-") ? "Noted." : "Ack.");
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
    { kind: "send", conversationId: receipt.conversationId },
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
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 2 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Hold mixed.")) {
        held = true;
        await gate.promise;
        return reply("Held done.");
      }
      if (text.endsWith("Ask mixed."))
        return reply([call("ask_router", { question: "Mixed question?" })], {
          stopReason: "toolUse",
        });
      return reply(text.startsWith("Ticket tk-") ? "Noted." : "Ack.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const project = f.project;
  const tracker = await trackPhaseProject(t, project);
  const ticket = await routerCreateTicket(project, { title: "Mixed phases" });
  await routerSendTicket(project, ticket.id, { kind: "start", title: "Held" }, "Hold mixed.");
  await waitFor(() => held, "first Worker running");
  const asker = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", title: "Asker" },
    "Ask mixed.",
  );
  await waitFor(
    async () => (await storedPhases(project, ticket.id))[1] === "waiting",
    "second Worker waiting",
  );
  await routerSendTicket(project, ticket.id, { kind: "start", title: "Queued" }, "Queued work.");
  await waitFor(
    async () =>
      (await project.tickets.events(ticket.id)).events.some((e) => e.type === "run.queued"),
    "third Worker queued",
  );
  assert.deepEqual(await storedPhases(project, ticket.id), [undefined, "waiting", "queued"]);
  const mixed = await assertPhaseParity(tracker, ticket.id);
  assert.deepEqual(
    mixed.snapshotTicket?.workerProgress?.map((entry) => entry.phase),
    [undefined, "waiting", "queued"],
  );
  gate.resolve();
  await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", conversationId: asker.conversationId },
    "Mixed answer.",
  );
  await waitFor(() => isProjectQuiet(project), "all Workers settled");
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
      return reply(text.startsWith("Ticket tk-") ? "Noted." : "Ack.");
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
    const live = await tx.doc(LiveDoc, receipt.conversationId as ConversationId);
    delete live.run;
  }, BACKGROUND_CONTEXT);
  await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", conversationId: receipt.conversationId },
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
    conversationId: receipt.conversationId,
    run: receipt.run,
  });
  assert.equal(stopped.status, "stopped");
  assert.deepEqual(await storedPhases(project, ticket.id), [undefined]);
  const ended = await assertPhaseParity(tracker, ticket.id);
  assert.equal(ended.snapshotTicket?.workerProgress, undefined);
  assert.equal((await project.tickets.result(ticket.id, receipt.run)).outcome, "stopped");
});
