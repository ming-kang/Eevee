import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  MAX_QUESTION_BYTES,
  MAX_TODOS,
  type ProjectChange,
  QuestionId,
  TICKET_TITLE_CHARS,
  TODO_CHARS,
} from "@eevee/protocol";
import { withdrawRouterQuestion } from "../src/question-ops.ts";
import { deriveProjectActivitySummary } from "../src/views.ts";
import {
  openTestProject,
  routerCreateTicket,
  routerUpdateTicket,
  startTicket,
} from "./project-fixture.ts";

test("recent closed rows page backwards while open work and pending questions stay loaded", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const p = f.project;
  const worker = await startTicket(p, { title: "Old active", prompt: "Wait" });
  for (let i = 0; i < 70; i++) {
    const { id } = await routerCreateTicket(p, { title: `Ticket ${i}` });
    await routerUpdateTicket(p, id, { status: "stopped", allWorkers: true });
    await p.questions.create({ items: [{ question: `Question ${i}?` }] });
  }
  for (let i = 1; i <= 60; i++)
    await withdrawRouterQuestion(p.harness, QuestionId.from(i), BACKGROUND_CONTEXT);
  const state = await p.snapshot();
  assert.deepEqual(state.counts, {
    totalTickets: 71,
    openTickets: 1,
    runningTickets: 1,
    blockedTickets: 0,
    pendingQuestions: 10,
    totalQuestions: 70,
  });
  assert.equal(deriveProjectActivitySummary(state).pendingQuestionCount, 10);
  assert.ok(state.tickets.some((row) => row.id === worker.id));
  assert.equal(state.tickets.length, 33);
  assert.equal(state.questions.length, 32);
  assert.deepEqual(state.history, { tickets: 38 });
  const { history, snapshot, questions, tickets } = await f.restart();
  const reopened = await snapshot();
  assert.deepEqual(reopened.history, state.history);
  assert.deepEqual(reopened.counts, state.counts);
  assert.deepEqual(reopened.tickets, state.tickets);
  assert.deepEqual(reopened.questions, state.questions);
  assert.equal((await questions.get(QuestionId.from(1))).items[0]?.question, "Question 0?");
  assert.ok(reopened.history);
  const first = await history(reopened.history);
  assert.deepEqual(first.history, { tickets: 6 });
  assert.ok(first.history);
  const last = await history(first.history);
  assert.equal(last.history, undefined);
  assert.equal(last.tickets[0]?.id, "t-2");
  for (const ticket of reopened.tickets.slice(1)) await tickets.delete(ticket.id);
  const after = await snapshot();
  assert.equal(after.counts.totalTickets, 39);
  assert.deepEqual(after.history, { tickets: 38 });
  assert.equal((await history(after.history)).tickets.length, 32);
});

test("Ticket and question rows carry everything they show and stay small enough to send", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const p = f.project;
  const changes: ProjectChange[] = [];
  p.subscribeEvents({ change: (patch) => changes.push(patch) });
  const title = "长".repeat(TICKET_TITLE_CHARS);
  const todos = Array.from({ length: MAX_TODOS }, () => ({ text: "长".repeat(TODO_CHARS) }));
  const ticket = await routerCreateTicket(p, { title, body: "长".repeat(50_000), todos });
  const preview = "p".repeat(MAX_QUESTION_BYTES - 200);
  const question = await p.questions.create({
    items: [{ question: "Pick?", options: [{ label: "A", preview }] }],
  });
  const state = await p.snapshot();
  const [row] = state.tickets;
  assert.equal(row?.title, title);
  assert.deepEqual(row.todos, ticket.todos);
  assert.deepEqual(state.questions, [question]);
  assert.ok(Buffer.byteLength(JSON.stringify(row)) < 64 * 1024);
  assert.deepEqual(
    changes.flatMap((change) => change.tickets),
    state.tickets,
  );
  assert.deepEqual(
    changes.flatMap((change) => change.questions),
    state.questions,
  );
});

test("overlong titles, to-dos and questions are refused before anything is saved", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const p = f.project;
  const todos = Array.from({ length: MAX_TODOS }, (_, i) => ({ text: `Check ${i}` }));
  const { id, revision } = await routerCreateTicket(p, { title: "Full", todos });
  const refused = { code: "invalid_request" };
  const long = "x".repeat(TICKET_TITLE_CHARS + 1);
  await assert.rejects(routerCreateTicket(p, { title: long }), refused);
  await assert.rejects(routerUpdateTicket(p, id, { title: long }), refused);
  const wordy = { text: "x".repeat(TODO_CHARS + 1) };
  await assert.rejects(routerCreateTicket(p, { title: "Wordy", todos: [wordy] }), refused);
  await assert.rejects(routerUpdateTicket(p, id, { todos: [{ text: "One more" }] }), refused);
  await assert.rejects(
    p.questions.create({
      items: [
        {
          question: "Pick?",
          options: [{ label: "A", preview: "长".repeat(MAX_QUESTION_BYTES / 3) }],
        },
      ],
    }),
    refused,
  );
  const state = await p.snapshot();
  assert.deepEqual(
    state.tickets.map((row) => [row.id, row.revision]),
    [[id, revision]],
  );
  assert.deepEqual(state.questions, []);
});
