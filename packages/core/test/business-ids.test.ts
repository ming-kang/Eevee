import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { MAX_SERIAL, QuestionId, TicketId, ticketTitle } from "@eevee/protocol";
import { nextSerialCounter, ProjectIndexDoc, TicketDoc, TicketIndexDoc } from "../src/docs.ts";
import { ProjectError } from "../src/errors.ts";
import { withdrawRouterQuestion } from "../src/question-ops.ts";
import { readStoredTicket } from "../src/ticket-store.ts";
import {
  fauxResponses,
  isProjectQuiet,
  newRouterTask,
  openTestProject,
  routerCloseWorker,
  routerCreateTicket,
  routerEditTicket,
  routerOpenTicket,
  routerSendTicket,
  startTicket,
  userCloseTicket,
  userDeleteTicket,
  waitFor,
} from "./project-fixture.ts";

function assertInvalidCounter(error: unknown): boolean {
  assert.ok(error instanceof ProjectError);
  assert.equal(error.code, "internal_error");
  return true;
}

async function expectRejectedCounters(
  badValues: readonly unknown[],
  setCounter: (value: unknown) => Promise<void>,
  write: () => Promise<unknown>,
  readCounter: () => Promise<unknown>,
): Promise<void> {
  for (const bad of badValues) {
    await setCounter(bad);
    await assert.rejects(write, assertInvalidCounter);
    assert.equal(await readCounter(), bad);
  }
}

test("concurrent Ticket and Question creation allocates unique contiguous serials", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { project } = f;
  const { harness } = project;

  const tickets = await Promise.all(
    Array.from({ length: 24 }, (_, i) =>
      routerCreateTicket(project, {
        content: `# Ticket ${i}\n\n- [ ] First\n- [ ] Second\n`,
      }),
    ),
  );
  assert.deepEqual(
    tickets.map((ticket) => TicketId.number(ticket.id)).sort((a, b) => a - b),
    Array.from({ length: 24 }, (_, i) => i + 1),
  );
  for (const ticket of tickets) {
    assert.match(ticket.content, /# Ticket \d+/);
    assert.equal("todos" in ticket, false);
  }
  assert.equal((await harness.snapshot(TicketIndexDoc, BACKGROUND_CONTEXT))?.lastTicket, 24);

  const questions = await Promise.all(
    Array.from({ length: 24 }, (_, i) =>
      project.questions.create({ items: [{ question: `Question ${i}?` }] }),
    ),
  );
  assert.deepEqual(
    questions.map((question) => QuestionId.number(question.id)).sort((a, b) => a - b),
    Array.from({ length: 24 }, (_, i) => i + 1),
  );
  assert.equal((await harness.snapshot(ProjectIndexDoc, BACKGROUND_CONTEXT))?.lastQuestion, 24);
});

test("deleting the newest Ticket and clearing questions never reuse serials across restart", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const first = await routerCreateTicket(f.project, { content: "# Keep\n" });
  const doomed = await routerCreateTicket(f.project, { content: "# Delete me\n" });
  const answered = await f.project.questions.create({ items: [{ question: "Keep?" }] });
  const withdrawn = await f.project.questions.create({ items: [{ question: "Withdraw?" }] });
  await f.project.questions.answer(answered.id, { answers: ["Yes"] });
  await withdrawRouterQuestion(f.project.harness, withdrawn.id, BACKGROUND_CONTEXT);
  const orphaned = await f.project.questions.create({
    ticketId: doomed.id,
    items: [{ question: "Still needed?" }],
  });
  await assert.rejects(userDeleteTicket(f.project, doomed.id), { code: "ticket_busy" });
  await userCloseTicket(f.project, doomed.id);
  await userDeleteTicket(f.project, doomed.id);
  const project = await f.restart();

  const afterDelete = await routerCreateTicket(project, { content: "# After delete\n" });
  assert.equal(afterDelete.id, TicketId.from(3));
  const nextQuestion = await project.questions.create({ items: [{ question: "Next?" }] });
  assert.equal(nextQuestion.id, QuestionId.from(4));
  assert.equal((await project.questions.get(orphaned.id)).status, "withdrawn");
  assert.equal(ticketTitle((await project.tickets.get(first.id)).content), "Keep");
  await assert.rejects(project.tickets.get(doomed.id), { code: "ticket_not_found" });
  assert.equal((await project.questions.get(withdrawn.id)).status, "withdrawn");
});

test("reopening a Ticket and editing Markdown update content without legacy fields", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { project } = f;
  const ticket = await routerCreateTicket(project, {
    content: "# Checklist\n\n- [ ] One\n- [ ] Two\n",
  });
  const closed = await userCloseTicket(project, ticket.id);
  assert.ok(closed.closedAt !== undefined);
  const reopened = await routerOpenTicket(project, ticket.id);
  assert.equal(reopened.id, ticket.id);
  assert.equal(reopened.closedAt, undefined);
  const edited = await routerEditTicket(project, ticket.id, {
    oldText: "- [ ] One",
    newText: "- [x] One",
  });
  assert.match(edited.content, /- \[x\] One/);
  const stored = await project.harness.snapshot(TicketDoc, ticket.id, BACKGROUND_CONTEXT);
  assert.ok(stored?.ticket);
  assert.equal(stored.ticket.revision, edited.revision);
  assert.ok(stored.ticket.updatedAt >= ticket.createdAt);
  for (const key of [
    "todos",
    "lastTodo",
    "status",
    "specVersion",
    "round",
    "acceptances",
    "title",
    "body",
  ]) {
    assert.equal(key in stored.ticket, false, `StoredTicket has no ${key}`);
  }
});

test("missing, corrupted, exhausted and colliding counters reject writes without resetting", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { project } = f;
  const { harness } = project;

  for (const bad of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, "1"]) {
    assert.throws(() => nextSerialCounter(bad, "Test"), assertInvalidCounter);
  }

  const existingTicket = await routerCreateTicket(project, {
    content: "# Existing\n\nExisting body\n",
  });
  await project.questions.create({ items: [{ question: "Existing?" }] });

  const badJsonValues = [undefined, null, -1, 1.5, "1", true, MAX_SERIAL];
  await expectRejectedCounters(
    badJsonValues,
    (value) =>
      harness.commit(async (tx) => {
        const index = await tx.doc(TicketIndexDoc);
        if (value === undefined) Reflect.deleteProperty(index, "lastTicket");
        else Reflect.set(index, "lastTicket", value);
      }, BACKGROUND_CONTEXT),
    () => routerCreateTicket(project, { content: "# Rejected\n" }),
    async () => (await harness.snapshot(TicketIndexDoc, BACKGROUND_CONTEXT))?.lastTicket,
  );
  assert.deepEqual(
    (await project.tickets.list()).map((ticket) => ticket.id),
    [existingTicket.id],
  );

  await harness.commit(async (tx) => {
    const index = await tx.doc(TicketIndexDoc);
    index.lastTicket = 1;
  }, BACKGROUND_CONTEXT);
  await expectRejectedCounters(
    [...badJsonValues, 0],
    (value) =>
      harness.commit(async (tx) => {
        const index = await tx.doc(TicketIndexDoc);
        if (value === undefined) Reflect.deleteProperty(index, "lastTicket");
        else Reflect.set(index, "lastTicket", value);
      }, BACKGROUND_CONTEXT),
    () => routerCreateTicket(project, { content: "# Rejected collision\n" }),
    async () => (await harness.snapshot(TicketIndexDoc, BACKGROUND_CONTEXT))?.lastTicket,
  );

  await harness.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    index.lastQuestion = 1;
  }, BACKGROUND_CONTEXT);
  await expectRejectedCounters(
    badJsonValues,
    (value) =>
      harness.commit(async (tx) => {
        const index = await tx.doc(ProjectIndexDoc);
        if (value === undefined) Reflect.deleteProperty(index, "lastQuestion");
        else Reflect.set(index, "lastQuestion", value);
      }, BACKGROUND_CONTEXT),
    () => project.questions.create({ items: [{ question: "Rejected?" }] }),
    async () => (await harness.snapshot(ProjectIndexDoc, BACKGROUND_CONTEXT))?.lastQuestion,
  );
  await harness.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    index.lastQuestion = 1;
  }, BACKGROUND_CONTEXT);
  assert.equal((await project.questions.list()).length, 1);
});

test("rolled-back transactions do not burn candidate serials", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { project } = f;

  await assert.rejects(routerCreateTicket(project, { content: "   \n" }), {
    code: "invalid_request",
  });
  await assert.rejects(
    project.questions.create({
      ticketId: TicketId.from(99),
      items: [{ question: "Orphan?" }],
    }),
    { code: "ticket_not_found" },
  );

  const ticket = await routerCreateTicket(project, {
    content: "# Valid\n\nrepeat body\n",
  });
  assert.equal(ticket.id, TicketId.from(1));
  const question = await project.questions.create({ items: [{ question: "Valid?" }] });
  assert.equal(question.id, QuestionId.from(1));

  await assert.rejects(
    routerEditTicket(project, ticket.id, { oldText: "e", newText: "x" }),
    /exactly once/,
  );
  await assert.rejects(
    routerEditTicket(project, ticket.id, { oldText: "missing", newText: "x" }),
    /not found/,
  );
  const valid = await routerEditTicket(project, ticket.id, {
    oldText: "repeat body",
    newText: "updated body",
  });
  assert.match(valid.content, /updated body/);
  assert.equal((await project.tickets.get(ticket.id)).content, valid.content);
});

test("concurrent Router preparations admit one input and replay the same receipt after restart", async (t) => {
  const f = await openTestProject({ responses: [fauxAssistantMessage("Received.")] });
  t.after(() => f.close());
  const { router, root } = f.project;
  const options = { request: { requestId: "same", fingerprint: "prompt" } };
  const preparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  const slow = router.send(() => {
    preparing.resolve();
    return release.promise;
  }, options);
  await preparing.promise;
  const sent = await router.send("First expansion", options);
  release.resolve("Second expansion");
  const replay = { ...sent, deduplicated: true };
  assert.deepEqual(await slow, replay);
  await root.waitForIdle(BACKGROUND_CONTEXT);
  const entries = await root.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter((entry) => entry.kind === "pi.user").length, 1);

  const reopened = await f.restart();
  const neverPrepare = async () => assert.fail("replay must not re-expand the prompt");
  assert.deepEqual(await reopened.router.send(neverPrepare, options), replay);
});

test("idempotent replays preserve Ticket, Worker run, Question and close identities", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => fauxAssistantMessage("Delivered.")),
  });
  t.after(() => f.close());
  const { project } = f;
  const started = await startTicket(project, { title: "Work", prompt: "Deliver." });
  await waitFor(() => isProjectQuiet(project), "first delivery");

  const task = newRouterTask();
  const [sent, replayed] = await Promise.all([
    routerSendTicket(
      project,
      started.id,
      { kind: "start", profile: "Balanced", title: "Second" },
      "More.",
      task,
    ),
    routerSendTicket(
      project,
      started.id,
      { kind: "start", profile: "Balanced", title: "Second" },
      "More.",
      task,
    ),
  ]);
  assert.equal(sent.workerId, replayed.workerId);
  assert.equal((await project.tickets.get(started.id)).workers.length, 2);
  await waitFor(() => isProjectQuiet(project), "second delivery");
  await routerCloseWorker(project, started.workerId);
  await routerCloseWorker(project, sent.workerId);

  const question = await project.questions.create({
    ticketId: started.id,
    items: [{ question: "Ship?" }],
  });
  const [answered, answeredReplay] = await Promise.all([
    project.questions.answer(question.id, { answers: ["Yes"] }),
    project.questions.answer(question.id, { answers: ["Yes"] }),
  ]);
  assert.equal(answered.id, answeredReplay.id);
  assert.equal(answered.updatedAt, answeredReplay.updatedAt);

  const withdrawn = await project.questions.create({ items: [{ question: "Stale?" }] });
  const [firstWithdraw, secondWithdraw] = await Promise.all([
    withdrawRouterQuestion(project.harness, withdrawn.id, BACKGROUND_CONTEXT),
    withdrawRouterQuestion(project.harness, withdrawn.id, BACKGROUND_CONTEXT),
  ]);
  assert.equal(firstWithdraw.id, secondWithdraw.id);
  assert.equal(firstWithdraw.updatedAt, secondWithdraw.updatedAt);
  assert.equal((await project.questions.get(question.id)).status, "answered");

  const revision = (await project.tickets.get(started.id)).revision;
  const closeRequest = { revision, requestId: crypto.randomUUID() };
  const [closed, closedReplay] = await Promise.all([
    project.tickets.close(started.id, closeRequest),
    project.tickets.close(started.id, closeRequest),
  ]);
  assert.equal(closed.id, started.id);
  assert.equal(closed.closedAt, closedReplay.closedAt);
  assert.equal(closed.closedAt, (await project.tickets.get(started.id)).closedAt);
  await assert.rejects(
    project.tickets.close(started.id, { revision, requestId: crypto.randomUUID() }),
    { code: "revision_conflict" },
  );
});

test("every pending question and the recent closed ones stay loaded across withdrawals and restart", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { project } = f;
  for (let i = 1; i <= 36; i++) {
    await project.questions.create({ items: [{ question: `Question ${i}?` }] });
  }
  await withdrawRouterQuestion(project.harness, QuestionId.from(1), BACKGROUND_CONTEXT);
  await withdrawRouterQuestion(project.harness, QuestionId.from(35), BACKGROUND_CONTEXT);
  await project.questions.answer(QuestionId.from(36), { answers: ["Done"] });

  const state = await project.snapshot();
  assert.equal(state.counts.totalQuestions, 36);
  assert.equal(state.counts.pendingQuestions, 33);
  assert.deepEqual(
    state.questions.map((question) => QuestionId.number(question.id)),
    Array.from({ length: 35 }, (_, i) => i + 2),
  );
  const reopened = await f.restart();
  const restored = await reopened.snapshot();
  assert.deepEqual(restored.counts, state.counts);
  assert.deepEqual(restored.questions, state.questions);
});

test("business handles reject malformed raw IDs at the boundary", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { project } = f;
  for (const id of ["q-01", "q-0", " q-1", "q-1 "]) {
    assert.throws(() => QuestionId.parse(id), TypeError);
  }
  assert.throws(() => TicketId.parse("t-01"), TypeError);
  assert.throws(() => TicketId.parse("T-1"), TypeError);
  const ticket = await routerCreateTicket(project, {
    content: "# Exact IDs\n\n- [ ] First\n",
  });
  assert.equal((await project.tickets.get(ticket.id)).content, ticket.content);
  await assert.rejects(readStoredTicket(project.harness, "t-01" as TicketId, BACKGROUND_CONTEXT), {
    code: "ticket_not_found",
  });
  await assert.rejects(readStoredTicket(project.harness, TicketId.from(99), BACKGROUND_CONTEXT), {
    code: "ticket_not_found",
  });
});
