import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { MAX_SERIAL, NodeId, QuestionId, TicketId, TodoId } from "@eevee/protocol";
import { nextSerialCounter, ProjectIndexDoc, TicketDoc, TicketIndexDoc } from "../src/docs.ts";
import { ProjectError } from "../src/errors.ts";
import { EventsDoc, readTicketEvents } from "../src/events.ts";
import { withdrawRouterQuestion } from "../src/question-ops.ts";
import { readStoredTicket } from "../src/ticket-store.ts";
import {
  fauxResponses,
  isProjectQuiet,
  nextRouterDispatch,
  openTestProject,
  reviewReport,
  routerCreateTicket,
  routerSendTicket,
  routerUpdateTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

function assertInvalidCounter(error: unknown): boolean {
  assert.ok(error instanceof ProjectError);
  assert.equal(error.code, "invalid_action");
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

test("concurrent Ticket, Question and Today creation allocates unique contiguous serials", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { project } = f;
  const { harness } = project;

  const tickets = await Promise.all(
    Array.from({ length: 24 }, (_, i) =>
      routerCreateTicket(project, {
        title: `Ticket ${i}`,
        todos: [{ text: "First" }, { text: "Second" }],
      }),
    ),
  );
  assert.deepEqual(
    tickets.map((ticket) => TicketId.number(ticket.id)).sort((a, b) => a - b),
    Array.from({ length: 24 }, (_, i) => i + 1),
  );
  for (const ticket of tickets) {
    assert.deepEqual(
      ticket.todos.map((todo) => todo.id),
      [TodoId.from(1), TodoId.from(2)],
    );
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

  await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      project.today.edit("2026-12-15", { text: `- Root ${i}\n  - Leaf ${i}` }),
    ),
  );
  const today = await project.today.get("2026-12-15");
  assert.equal(today.nodes.length, 24);
  assert.deepEqual(
    today.nodes.map((node) => NodeId.number(node.id)),
    Array.from({ length: 24 }, (_, i) => i + 1),
  );
  for (let i = 0; i < today.nodes.length; i += 2) {
    const root = today.nodes[i];
    const leaf = today.nodes[i + 1];
    assert.ok(root && leaf);
    assert.equal(root.parentId, undefined);
    assert.equal(leaf.parentId, root.id);
    assert.equal(NodeId.number(leaf.id), NodeId.number(root.id) + 1);
  }
  assert.equal((await harness.snapshot(ProjectIndexDoc, BACKGROUND_CONTEXT))?.lastNode, 24);
});

test("deleting the newest Ticket and clearing questions or notes never reuse serials across restart", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const first = await routerCreateTicket(f.project, { title: "Keep" });
  const doomed = await routerCreateTicket(f.project, {
    title: "Delete me",
    todos: [{ text: "Gone" }],
  });
  const answered = await f.project.questions.create({ items: [{ question: "Keep?" }] });
  const withdrawn = await f.project.questions.create({ items: [{ question: "Withdraw?" }] });
  const day = await f.project.today.edit("2026-12-15", { text: "- Keep\n- Remove" });
  const [keepNode, removeNode] = day.nodes;
  assert.ok(keepNode && removeNode);
  await f.project.today.edit("2026-12-15", {
    nodeId: removeNode.id,
    remove: true,
    recursive: true,
  });
  await f.project.questions.answer(answered.id, { answers: ["Yes"] });
  await withdrawRouterQuestion(f.project.harness, withdrawn.id, BACKGROUND_CONTEXT);
  await f.project.tickets.delete(doomed.id);
  const project = await f.restart();

  const afterDelete = await routerCreateTicket(project, { title: "After delete" });
  assert.equal(afterDelete.id, TicketId.from(3));
  const nextQuestion = await project.questions.create({ items: [{ question: "Next?" }] });
  assert.equal(nextQuestion.id, QuestionId.from(3));
  const nextDay = await project.today.edit("2026-12-16", { text: "Next note" });
  assert.equal(nextDay.nodes[0]?.id, NodeId.from(3));
  assert.equal((await project.tickets.get(first.id)).title, "Keep");
  assert.deepEqual((await project.today.get("2026-12-15")).nodes, [keepNode]);
  await assert.rejects(project.tickets.get(doomed.id), { code: "ticket_not_found" });
  await assert.rejects(project.tickets.events(doomed.id), { code: "ticket_not_found" });
  assert.equal((await project.questions.get(withdrawn.id)).status, "withdrawn");
});

test("reopening a Ticket and replacing or clearing to-dos keeps lastTodo monotonic", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { project } = f;
  const ticket = await routerCreateTicket(project, {
    title: "Checklist",
    todos: [{ text: "One" }, { text: "Two" }],
  });
  const replaced = await routerUpdateTicket(project, ticket.id, {
    todos: [{ id: TodoId.from(1), text: "One" }, { text: "Three" }],
    expectedRevision: ticket.revision,
  });
  assert.deepEqual(
    replaced.todos.map((todo) => todo.id),
    [TodoId.from(1), TodoId.from(3)],
  );

  const cleared = await routerUpdateTicket(project, ticket.id, {
    todos: [],
    expectedRevision: replaced.revision,
  });
  assert.deepEqual(cleared.todos, []);

  const stopped = await project.tickets.stop(ticket.id, { status: "stopped", allWorkers: true });
  const reopened = await routerUpdateTicket(project, ticket.id, {
    status: "draft",
    expectedRevision: stopped.revision,
  });
  assert.equal(reopened.id, ticket.id);
  const added = await routerUpdateTicket(project, ticket.id, {
    todos: [{ text: "Four" }],
    expectedRevision: reopened.revision,
  });
  assert.deepEqual(
    added.todos.map((todo) => todo.id),
    [TodoId.from(4)],
  );
  const stored = await project.harness.snapshot(TicketDoc, ticket.id, BACKGROUND_CONTEXT);
  assert.equal(stored?.ticket?.lastTodo, 4);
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
    title: "Existing",
    todos: [{ text: "Existing todo" }],
  });
  await project.questions.create({ items: [{ question: "Existing?" }] });
  await project.today.edit("2026-12-15", { text: "Existing note" });

  const badJsonValues = [undefined, null, -1, 1.5, "1", true, MAX_SERIAL];
  await expectRejectedCounters(
    badJsonValues,
    (value) =>
      harness.commit(async (tx) => {
        const index = await tx.doc(TicketIndexDoc);
        if (value === undefined) Reflect.deleteProperty(index, "lastTicket");
        else Reflect.set(index, "lastTicket", value);
      }, BACKGROUND_CONTEXT),
    () => routerCreateTicket(project, { title: "Rejected" }),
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
    () => routerCreateTicket(project, { title: "Rejected collision" }),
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
  await expectRejectedCounters(
    [...badJsonValues, 0],
    (value) =>
      harness.commit(async (tx) => {
        const index = await tx.doc(ProjectIndexDoc);
        if (value === undefined) Reflect.deleteProperty(index, "lastNode");
        else Reflect.set(index, "lastNode", value);
      }, BACKGROUND_CONTEXT),
    () => project.today.edit("2026-12-16", { text: "Rejected cross-day note" }),
    async () => (await harness.snapshot(ProjectIndexDoc, BACKGROUND_CONTEXT))?.lastNode,
  );
  assert.deepEqual((await project.today.get("2026-12-16")).nodes, []);
  assert.deepEqual(
    (await project.today.get("2026-12-15")).nodes.map((node) => node.id),
    [NodeId.from(1)],
  );

  await harness.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    index.lastNode = 1;
  }, BACKGROUND_CONTEXT);
  const setLastTodo = (value: unknown) =>
    harness.commit(async (tx) => {
      const doc = await tx.doc(TicketDoc, existingTicket.id, null);
      assert.ok(doc.ticket);
      if (value === undefined) Reflect.deleteProperty(doc.ticket, "lastTodo");
      else Reflect.set(doc.ticket, "lastTodo", value);
    }, BACKGROUND_CONTEXT);
  await expectRejectedCounters(
    [...badJsonValues, 0],
    setLastTodo,
    async () => {
      const current = await project.tickets.get(existingTicket.id);
      return routerUpdateTicket(project, existingTicket.id, {
        todos: [{ text: "Rejected todo" }],
        expectedRevision: current.revision,
      });
    },
    async () =>
      (await harness.snapshot(TicketDoc, existingTicket.id, BACKGROUND_CONTEXT))?.ticket?.lastTodo,
  );
  assert.deepEqual(
    (await project.tickets.get(existingTicket.id)).todos.map((todo) => todo.id),
    [TodoId.from(1)],
  );
});

test("rolled-back transactions do not burn candidate serials", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { project } = f;

  await assert.rejects(routerCreateTicket(project, { title: "Invalid", todos: [{ text: "  " }] }), {
    code: "invalid_message",
  });
  await assert.rejects(
    project.questions.create({
      ticketId: TicketId.from(99),
      items: [{ question: "Orphan?" }],
    }),
    { code: "ticket_not_found" },
  );
  await assert.rejects(
    project.today.edit("2026-12-15", { text: "Orphan", parentId: NodeId.from(99) }),
    { code: "today_node_not_found" },
  );

  const ticket = await routerCreateTicket(project, {
    title: "Valid",
    todos: [{ text: "First" }],
  });
  assert.equal(ticket.id, TicketId.from(1));
  assert.equal(ticket.todos[0]?.id, TodoId.from(1));
  const question = await project.questions.create({ items: [{ question: "Valid?" }] });
  assert.equal(question.id, QuestionId.from(1));
  const page = await project.today.edit("2026-12-15", { text: "Valid note" });
  assert.equal(page.nodes[0]?.id, NodeId.from(1));

  await assert.rejects(
    routerUpdateTicket(project, ticket.id, {
      todos: [{ text: "Would be todo-2" }, { text: " " }],
      expectedRevision: ticket.revision,
    }),
    { code: "invalid_message" },
  );
  const valid = await routerUpdateTicket(project, ticket.id, {
    todos: [{ id: TodoId.from(1), text: "First" }, { text: "Actually todo-2" }],
    expectedRevision: ticket.revision,
  });
  assert.deepEqual(
    valid.todos.map((todo) => todo.id),
    [TodoId.from(1), TodoId.from(2)],
  );
});

test("concurrent Router preparations admit one input and replay the same receipt after restart", async (t) => {
  const f = await openTestProject({ responses: [fauxAssistantMessage("Received.")] });
  t.after(() => f.close());
  const { router, root } = f.project;
  const options = { request: { requestId: "same", fingerprint: "prompt" } };
  const preparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  const slow = router.send(
    () => {
      preparing.resolve();
      return release.promise;
    },
    BACKGROUND_CONTEXT,
    options,
  );
  await preparing.promise;
  const sent = await router.send("First expansion", BACKGROUND_CONTEXT, options);
  release.resolve("Second expansion");
  const replay = { ...sent, deduplicated: true };
  assert.deepEqual(await slow, replay);
  await root.waitForIdle(BACKGROUND_CONTEXT);
  const entries = await root.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter((entry) => entry.kind === "pi.user").length, 1);

  const reopened = await f.restart();
  const neverPrepare = async () => assert.fail("replay must not re-expand the prompt");
  assert.deepEqual(await reopened.router.send(neverPrepare, BACKGROUND_CONTEXT, options), replay);
});

test("idempotent replays preserve Ticket, Worker run, Question and acceptance identities", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => fauxAssistantMessage("Delivered.")),
  });
  t.after(() => f.close());
  const { project } = f;
  const started = await startTicket(project, { title: "Work", prompt: "Deliver." });
  await waitFor(() => isProjectQuiet(project), "first delivery");

  const dispatch = nextRouterDispatch();
  const [sent, replayed] = await Promise.all([
    routerSendTicket(project, started.id, { kind: "start", title: "Second" }, "More.", dispatch),
    routerSendTicket(project, started.id, { kind: "start", title: "Second" }, "More.", dispatch),
  ]);
  assert.equal(sent.workerId, replayed.workerId);
  assert.equal(sent.dispatchNo, replayed.dispatchNo);
  assert.equal((await project.tickets.get(started.id)).workers.length, 2);
  await waitFor(() => isProjectQuiet(project), "second delivery");
  await reviewReport(project, started.id, sent.workerId);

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
  const resolvedOn = async (stream: string) =>
    ((await project.harness.snapshot(EventsDoc, stream, BACKGROUND_CONTEXT))?.events ?? [])
      .filter((event) => event.type === "question.resolved")
      .map((event) => [event.data.questionId, event.data.how]);
  assert.deepEqual(await resolvedOn(`ticket:${started.id}`), [[question.id, "answered"]]);
  assert.deepEqual(await resolvedOn("project"), [[withdrawn.id, "withdrawn"]]);

  const current = await project.tickets.get(started.id);
  const completion = {
    status: "done" as const,
    expectedRevision: current.revision,
    acceptance: { reportWorkers: [sent.workerId] },
  };
  const [done, doneReplay] = await Promise.all([
    routerUpdateTicket(project, started.id, completion),
    routerUpdateTicket(project, started.id, completion),
  ]);
  assert.equal(done.id, started.id);
  assert.equal(done.revision, doneReplay.revision);
  assert.deepEqual(done.acceptance, doneReplay.acceptance);
  assert.equal((await project.tickets.acceptances(started.id)).acceptances.length, 1);
});

test("question history and reverse cursors stay contiguous across withdrawals and restart", async (t) => {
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
  assert.equal(state.history?.questions, 4);

  const older = await project.history({ questions: 4 });
  assert.deepEqual(
    older.questions.map((question) => [question.id, question.status]),
    [
      ["q-1", "withdrawn"],
      ["q-2", "pending"],
      ["q-3", "pending"],
      ["q-4", "pending"],
    ],
  );
  assert.equal(older.history, undefined);

  const reopened = await f.restart();
  const restored = await reopened.snapshot();
  assert.deepEqual(restored.counts, state.counts);
  assert.deepEqual(restored.questions, state.questions);
  assert.deepEqual(restored.history, state.history);
  assert.deepEqual(await reopened.history({ questions: 4 }), older);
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
    title: "Exact IDs",
    todos: [{ text: "First" }],
  });
  await assert.rejects(
    routerUpdateTicket(project, ticket.id, JSON.parse('{"check":[" todo-1 "]}')),
    {
      code: "invalid_message",
    },
  );
  assert.equal((await project.tickets.get(ticket.id)).todos[0]?.done, false);
  await assert.rejects(readStoredTicket(project.harness, TicketId.from(99), BACKGROUND_CONTEXT), {
    code: "ticket_not_found",
  });
  await assert.rejects(
    readTicketEvents(project.harness, TicketId.from(99), {}, BACKGROUND_CONTEXT),
    {
      code: "ticket_not_found",
    },
  );
});
