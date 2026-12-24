import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ProjectChange, QuestionId } from "@eevee/protocol";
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

test("hundreds of open Tickets all stay in the snapshot, with the largest summaries cut to fit", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const p = f.project;
  const text = "长".repeat(400);
  for (let i = 0; i < 600; i++) {
    const large = i % 2 === 0;
    await routerCreateTicket(p, {
      title: `Open ${i}`,
      body: large ? text : "Short",
      ...(large && { todos: Array.from({ length: 10 }, () => ({ text })) }),
    });
  }
  const live = await p.snapshot();
  const cold = await (await f.restart()).snapshot();
  for (const state of [live, cold]) {
    assert.equal(state.tickets.length, 600);
    assert.equal(state.counts.openTickets, 600);
    assert.ok(Buffer.byteLength(JSON.stringify(state)) <= 2 * 1024 * 1024);
    const cut = state.tickets.filter((row) => row.partial);
    assert.ok(cut.length > 0 && cut.length < 300);
    assert.ok(cut.every((row) => row.title && row.preview && row.status === "open"));
  }
});

test("large Ticket and question rows stay small on both snapshot and change paths without truncating detail", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const p = f.project;
  const changes: ProjectChange[] = [];
  p.subscribeEvents({ change: (patch) => changes.push(patch) });
  const body = "a".repeat(50000);
  const ticket = await routerCreateTicket(p, { title: "Large", todos: [{ text: body }] });
  const q = await p.questions.create({
    items: [{ question: "Pick?", options: [{ label: "A", preview: body }] }],
  });
  const state = await p.snapshot();
  assert.equal(state.tickets[0]?.partial, true);
  assert.equal(state.questions[0]?.partial, true);
  assert.ok(Buffer.byteLength(JSON.stringify(changes)) < 4096);
  assert.deepEqual(
    changes.flatMap((change) => change.tickets),
    state.tickets,
  );
  assert.deepEqual(
    changes.flatMap((change) => change.questions),
    state.questions,
  );
  assert.equal((await p.tickets.get(ticket.id)).todos[0]?.text, body);
  assert.equal((await p.questions.get(q.id)).items[0]?.options?.[0]?.preview, body);
});
