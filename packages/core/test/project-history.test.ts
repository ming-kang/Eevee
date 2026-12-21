import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ProjectChange, QuestionId } from "@eevee/protocol";
import { readLatestSeq } from "../src/events.ts";
import { withdrawRouterQuestion } from "../src/question-ops.ts";
import { deriveProjectActivitySummary } from "../src/views.ts";
import { openTestProject, routerCreateTicket, startTicket } from "./project-fixture.ts";

test("only recent and active rows are retained across commits and cold starts", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const p = f.project;
  const worker = await startTicket(p, { title: "Old active", prompt: "Wait" });
  for (let i = 0; i < 70; i++) {
    await routerCreateTicket(p, { title: `Ticket ${i}` });
    await p.questions.create({ items: [{ question: `Question ${i}?` }] });
  }
  const state = await p.snapshot();
  assert.deepEqual(state.counts, {
    totalTickets: 71,
    runningTickets: 1,
    failedTickets: 0,
    pendingQuestions: 70,
    totalQuestions: 70,
  });
  assert.equal(deriveProjectActivitySummary(state).pendingQuestionCount, 70);
  assert.ok(state.tickets.some((row) => row.id === worker.id));
  assert.equal(state.tickets.length, 33);
  assert.ok(state.questions.length < 70);
  assert.deepEqual(state.history, { tickets: 39, questions: 38 });
  const { history, snapshot, questions, tickets, harness } = await f.restart();
  const reopened = await snapshot();
  assert.deepEqual(reopened.history, state.history);
  assert.deepEqual(reopened.counts, state.counts);
  assert.deepEqual(reopened.tickets, state.tickets);
  assert.deepEqual(reopened.questions, state.questions);
  assert.equal((await questions.get(QuestionId.from(1))).items[0]?.question, "Question 0?");
  assert.ok(reopened.history);
  const first = await history(reopened.history);
  assert.deepEqual(first.history, { tickets: 7, questions: 6 });
  assert.ok(first.history);
  const last = await history(first.history);
  assert.equal(last.history, undefined);
  assert.equal(last.tickets[0]?.id, worker.id);
  assert.equal(last.questions[0]?.id, "q-1");
  await withdrawRouterQuestion(harness, QuestionId.from(1), BACKGROUND_CONTEXT);
  assert.equal((await snapshot()).counts?.pendingQuestions, 69);
  for (const ticket of reopened.tickets.slice(1)) await tickets.delete(ticket.id);
  const after = await snapshot();
  assert.equal(after.counts?.totalTickets, 39);
  assert.equal(after.history?.tickets, 39);
  assert.equal((await history({ tickets: after.history?.tickets })).tickets.length, 32);
});

test("note edits publish only the revision and cold starts recover it without paging notes", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const p = f.project;
  const initial = await p.snapshot();
  assert.equal(initial.notesRevision, 0);
  const eventSeq = await readLatestSeq(p.harness, BACKGROUND_CONTEXT);
  const changes: ProjectChange[] = [];
  p.subscribeEvents({ change: (patch) => changes.push(patch) });
  const day = "2026-12-01";
  const { revision } = await p.notes.edit({ in: day, text: "large note".repeat(5000) });
  assert.ok(revision > 0);
  assert.deepEqual(
    changes.map((patch) => patch.notesRevision),
    [revision],
  );
  assert.ok(Buffer.byteLength(JSON.stringify(changes)) < 1024);
  assert.equal(await readLatestSeq(p.harness, BACKGROUND_CONTEXT), eventSeq);
  assert.deepEqual(await p.snapshot(), {
    ...initial,
    seq: initial.seq + 1,
    notesRevision: revision,
  });
  const reopened = await f.restart();
  const restored = await reopened.snapshot();
  assert.equal(restored.notesRevision, revision);
  assert.ok(Buffer.byteLength(JSON.stringify(restored)) < 4096);
  assert.deepEqual(await reopened.history({}), { tickets: [], questions: [] });
  assert.deepEqual(await reopened.notes.dates(), { dates: [day], revision });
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
