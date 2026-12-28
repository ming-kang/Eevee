import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  MAX_QUESTION_BYTES,
  type ProjectState,
  QuestionId,
  TICKET_TITLE_CHARS,
} from "@eevee/protocol";
import { TicketDoc } from "../src/docs.ts";
import { withdrawRouterQuestion } from "../src/question-ops.ts";
import { deriveProjectActivitySummary } from "../src/views.ts";
import {
  openTestProject,
  routerCloseTicket,
  routerCreateTicket,
  routerEditTicket,
  startTicket,
  userDeleteTicket,
} from "./project-fixture.ts";

test("recent closed rows page backwards while open work and pending questions stay loaded", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const p = f.project;
  const worker = await startTicket(p, { title: "Old active", prompt: "Wait" });
  for (let i = 0; i < 70; i++) {
    const { id } = await routerCreateTicket(p, { content: `# Ticket ${i}\n` });
    await routerCloseTicket(p, id);
    await p.questions.create({ items: [{ question: `Question ${i}?` }] });
  }
  for (let i = 1; i <= 60; i++) {
    await withdrawRouterQuestion(p.harness, QuestionId.from(i), BACKGROUND_CONTEXT);
  }
  const state = await p.snapshot();
  assert.deepEqual(state.counts, {
    totalTickets: 71,
    openTickets: 1,
    runningTickets: 1,
    pendingQuestions: 10,
    totalQuestions: 70,
  });
  assert.equal(deriveProjectActivitySummary(state).pendingQuestionCount, 10);
  assert.ok(state.tickets.some((row) => row.id === worker.id));
  assert.equal(state.tickets.length, 33);
  assert.deepEqual(
    new Set(Object.keys(state.revisions?.tickets ?? {})),
    new Set(state.tickets.map(({ id }) => id)),
  );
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
  for (const ticket of reopened.tickets.slice(1)) await userDeleteTicket({ tickets }, ticket.id);
  const after = await snapshot();
  assert.equal(after.counts.totalTickets, 39);
  assert.deepEqual(after.history, { tickets: 6 });
  assert.equal((await history(after.history)).tickets.length, 6);
});

test("Ticket and question summary rows carry Markdown-derived fields and stay small enough to send", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const p = f.project;
  const snapshots: ProjectState[] = [];
  p.subscribe((state) => snapshots.push(state));
  const title = "长".repeat(TICKET_TITLE_CHARS);
  const ticket = await routerCreateTicket(p, {
    content: `# ${title}\n\n${"长".repeat(50_000)}\n\n- [ ] one\n- [x] two\n`,
  });
  const preview = "p".repeat(MAX_QUESTION_BYTES - 200);
  const question = await p.questions.create({
    items: [{ question: "Pick?", options: [{ label: "A", preview }] }],
  });
  const state = await p.snapshot();
  const [row] = state.tickets;
  assert.ok(row);
  assert.equal(row.title, title);
  assert.deepEqual(row.todoProgress, { total: 2, completed: 1 });
  assert.equal(typeof row.preview, "string");
  assert.deepEqual(state.questions, [question]);
  assert.ok(Buffer.byteLength(JSON.stringify(row)) < 64 * 1024);
  assert.deepEqual(snapshots.at(-1)?.tickets, state.tickets);
  assert.deepEqual(snapshots.at(-1)?.questions, state.questions);
  assert.equal(ticket.content.includes(title), true);
});

test("empty content, invalid text edits and overlong questions are refused before anything is saved", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const p = f.project;
  await assert.rejects(routerCreateTicket(p, { content: "   \n" }), {
    code: "invalid_request",
  });
  const { id } = await routerCreateTicket(p, {
    content: "# Full\n\nrepeat\n\n- [ ] Check 0\n",
  });
  const initialUpdatedAt = (await p.harness.snapshot(TicketDoc, id, BACKGROUND_CONTEXT))?.ticket
    ?.updatedAt;
  assert.ok(initialUpdatedAt !== undefined);
  await assert.rejects(routerEditTicket(p, id, { oldText: "", newText: "x" }), {
    code: "invalid_request",
  });
  await assert.rejects(routerEditTicket(p, id, { oldText: "missing text", newText: "x" }), {
    code: "invalid_request",
  });
  await assert.rejects(routerEditTicket(p, id, { oldText: "e", newText: "x" }), /exactly once/);
  await assert.rejects(
    p.questions.create({
      items: [
        {
          question: "Pick?",
          options: [{ label: "A", preview: "长".repeat(MAX_QUESTION_BYTES / 3) }],
        },
      ],
    }),
    { code: "invalid_request" },
  );
  const ticket = await p.tickets.get(id);
  assert.equal(ticket.content, "# Full\n\nrepeat\n\n- [ ] Check 0\n");
  const stored = await p.harness.snapshot(TicketDoc, id, BACKGROUND_CONTEXT);
  assert.equal(stored?.ticket?.updatedAt, initialUpdatedAt);
  assert.deepEqual(await p.tickets.list(), [ticket]);
  assert.deepEqual(await p.questions.list(), []);
});
