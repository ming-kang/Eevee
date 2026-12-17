import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { parseNoticeData } from "@eevee/protocol";
import { ProjectIndexDoc, readRouterQuestion, type StoredTicket, TicketsDoc } from "../src/docs.ts";
import { ProjectError } from "../src/errors.ts";
import { EventsDoc } from "../src/events.ts";
import {
  answerRouterQuestion,
  createRouterQuestion,
  invalidateTicketQuestionsInTx,
  withdrawRouterQuestion,
} from "../src/question-ops.ts";

async function openHarness(t: TestContext): Promise<Harness> {
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  await harness.root(BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  return harness;
}

async function eventsIn(harness: Harness, stream: string) {
  return (await harness.snapshot(EventsDoc, stream, BACKGROUND_CONTEXT))?.events ?? [];
}

async function projectEvents(harness: Harness) {
  return eventsIn(harness, "project");
}

async function rootEntries(harness: Harness) {
  const root = await harness.root(BACKGROUND_CONTEXT);
  return (await root.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items;
}

function questionNotices(entries: Awaited<ReturnType<typeof rootEntries>>) {
  return entries.flatMap((entry) => {
    const notice = parseNoticeData(entry.data);
    return notice?.type === "question_answered" ? [notice] : [];
  });
}

async function pendingIndex(harness: Harness) {
  return (await harness.snapshot(ProjectIndexDoc, BACKGROUND_CONTEXT))?.pendingQuestionIds;
}

async function resolvedEvents(harness: Harness) {
  return (await projectEvents(harness)).filter((event) => event.type === "question.resolved");
}

async function addTicket(harness: Harness, id: string) {
  await harness.commit(async (tx) => {
    const { tickets } = await tx.doc(TicketsDoc);
    if (!tickets.some((ticket) => ticket.id === id)) {
      tickets.push({
        id,
        title: "Ticket",
        status: "draft",
        body: "",
        specVersion: 1,
        todos: [],
        workers: [],
        activeTasks: 0,
        failedTasks: 0,
        createdAt: 1,
        updatedAt: 1,
        revision: 1,
        nextTodoSeq: 1,
      } as unknown as StoredTicket);
    }
  }, BACKGROUND_CONTEXT);
}

test("answering a question atomically updates its pending index, event and notice", async (t) => {
  const harness = await openHarness(t);
  const first = await createRouterQuestion(
    harness,
    { items: [{ question: "Which layout?" }, { question: "Add tests?" }] },
    BACKGROUND_CONTEXT,
  );
  const second = await createRouterQuestion(
    harness,
    { items: [{ question: "Later?" }] },
    BACKGROUND_CONTEXT,
  );
  assert.equal(first.id, "q-1");
  assert.equal(second.id, "q-2");
  assert.deepEqual(await pendingIndex(harness), [first.id, second.id]);

  const resolved = await answerRouterQuestion(
    harness,
    first.id,
    { answers: ["Sections", "Yes"] },
    BACKGROUND_CONTEXT,
  );
  assert.equal(resolved.status, "answered");
  assert.deepEqual(resolved.answers, ["Sections", "Yes"]);
  assert.deepEqual(
    resolved.items.map((item) => item.question),
    ["Which layout?", "Add tests?"],
  );
  assert.deepEqual(await readRouterQuestion(harness, first.id, BACKGROUND_CONTEXT), resolved);
  const index = await harness.snapshot(ProjectIndexDoc, BACKGROUND_CONTEXT);
  assert.equal(index?.nextQuestionSeq, 3);
  assert.deepEqual(index?.pendingQuestionIds, [second.id]);

  const created = (await projectEvents(harness)).filter(
    (event) => event.type === "question.created",
  );
  assert.equal(created.length, 2);
  assert.deepEqual(created[0]?.data, { questionId: first.id, item: first });
  const events = await resolvedEvents(harness);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0]?.data, { questionId: first.id, how: "answered", item: resolved });

  const entries = await rootEntries(harness);
  assert.equal(entries.length, 1);
  assert.deepEqual(parseNoticeData(entries[0]?.data), {
    type: "question_answered",
    questionId: first.id,
    questions: ["Which layout?", "Add tests?"],
    answers: ["Sections", "Yes"],
  });
  assert.match(entries[0]?.model?.[0]?.content?.toString() ?? "", /answered your questions/);
});

test("an identical duplicate answer is deduplicated without a second notice", async (t) => {
  const harness = await openHarness(t);
  const question = await createRouterQuestion(
    harness,
    { items: [{ question: "Port?" }] },
    BACKGROUND_CONTEXT,
  );
  const settled = await Promise.allSettled([
    answerRouterQuestion(harness, question.id, { answers: ["8080"] }, BACKGROUND_CONTEXT),
    answerRouterQuestion(harness, question.id, { answers: ["8080"] }, BACKGROUND_CONTEXT),
  ]);
  assert.ok(settled.every((result) => result.status === "fulfilled"));
  const again = await answerRouterQuestion(
    harness,
    question.id,
    { answers: ["8080"] },
    BACKGROUND_CONTEXT,
  );
  assert.equal(again.status, "answered");
  assert.equal(
    again.updatedAt,
    settled[0]?.status === "fulfilled" ? settled[0].value.updatedAt : -1,
  );
  assert.equal((await resolvedEvents(harness)).length, 1);
  assert.equal(questionNotices(await rootEntries(harness)).length, 1);
  await assert.rejects(
    answerRouterQuestion(harness, question.id, { answers: ["3000"] }, BACKGROUND_CONTEXT),
    (error: unknown) => {
      assert.ok(error instanceof ProjectError);
      assert.equal(error.code, "question_closed");
      return true;
    },
  );
  assert.deepEqual((await readRouterQuestion(harness, question.id, BACKGROUND_CONTEXT))?.answers, [
    "8080",
  ]);
  assert.equal(questionNotices(await rootEntries(harness)).length, 1);
});

test("unknown, malformed and miscounted answers fail without side effects", async (t) => {
  const harness = await openHarness(t);
  const question = await createRouterQuestion(
    harness,
    { items: [{ question: "Which layout?" }, { question: "Add tests?" }] },
    BACKGROUND_CONTEXT,
  );
  const eventsBefore = (await projectEvents(harness)).length;
  const entriesBefore = (await rootEntries(harness)).length;

  await assert.rejects(
    answerRouterQuestion(harness, "q-99", { answers: ["A"] }, BACKGROUND_CONTEXT),
    { code: "question_not_found" },
  );
  await assert.rejects(withdrawRouterQuestion(harness, "q-99", BACKGROUND_CONTEXT), {
    code: "question_not_found",
  });
  await assert.rejects(
    answerRouterQuestion(harness, "inb-1", { answers: ["A", "B"] }, BACKGROUND_CONTEXT),
    { code: "question_not_found" },
  );
  await assert.rejects(
    answerRouterQuestion(harness, question.id, { answers: ["One"] }, BACKGROUND_CONTEXT),
    { code: "invalid_answer" },
  );
  await assert.rejects(
    answerRouterQuestion(harness, question.id, { answers: ["", "  \n"] }, BACKGROUND_CONTEXT),
    { code: "invalid_answer" },
  );
  assert.deepEqual(await pendingIndex(harness), [question.id]);
  assert.equal(
    (await readRouterQuestion(harness, question.id, BACKGROUND_CONTEXT))?.status,
    "pending",
  );
  assert.equal((await projectEvents(harness)).length, eventsBefore);
  assert.equal((await rootEntries(harness)).length, entriesBefore);
});

test("withdrawing a stale question records no user answer and sends no notice", async (t) => {
  const harness = await openHarness(t);
  const question = await createRouterQuestion(
    harness,
    { items: [{ question: "Ship today?" }] },
    BACKGROUND_CONTEXT,
  );

  const withdrawn = await withdrawRouterQuestion(harness, question.id, BACKGROUND_CONTEXT);
  assert.equal(withdrawn.status, "withdrawn");
  assert.equal(withdrawn.answers, undefined);
  assert.deepEqual(await pendingIndex(harness), []);
  const events = await resolvedEvents(harness);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0]?.data, { questionId: question.id, how: "withdrawn", item: withdrawn });
  assert.equal((await rootEntries(harness)).length, 0);
  assert.deepEqual(questionNotices(await rootEntries(harness)), []);

  const repeated = await withdrawRouterQuestion(harness, question.id, BACKGROUND_CONTEXT);
  assert.deepEqual(repeated, withdrawn);
  assert.equal((await resolvedEvents(harness)).length, 1);
  assert.equal((await rootEntries(harness)).length, 0);

  await assert.rejects(
    answerRouterQuestion(harness, question.id, { answers: ["Yes"] }, BACKGROUND_CONTEXT),
    { code: "question_closed" },
  );
  assert.equal(
    (await readRouterQuestion(harness, question.id, BACKGROUND_CONTEXT))?.answers,
    undefined,
  );
  assert.equal((await rootEntries(harness)).length, 0);
});

test("Ticket invalidation withdraws its questions instead of recording a user dismissal", async (t) => {
  const harness = await openHarness(t);
  const ticketId = "tk-1234abcd";
  await addTicket(harness, ticketId);
  const question = await createRouterQuestion(
    harness,
    { ticketId, items: [{ question: "Approve the scope?" }] },
    BACKGROUND_CONTEXT,
  );

  await harness.commit(
    (tx) => invalidateTicketQuestionsInTx(tx, ticketId, Date.now(), { conversationId: 9, run: 1 }),
    BACKGROUND_CONTEXT,
  );
  assert.equal(
    (await readRouterQuestion(harness, question.id, BACKGROUND_CONTEXT))?.status,
    "pending",
  );

  await harness.commit(
    (tx) => invalidateTicketQuestionsInTx(tx, ticketId, Date.now(), "all"),
    BACKGROUND_CONTEXT,
  );
  const withdrawn = await readRouterQuestion(harness, question.id, BACKGROUND_CONTEXT);
  assert.equal(withdrawn?.status, "withdrawn");
  assert.equal(withdrawn?.answers, undefined);
  assert.deepEqual(await pendingIndex(harness), []);
  const events = (await eventsIn(harness, `ticket:${ticketId}`)).filter(
    (event) => event.type === "question.resolved",
  );
  assert.equal(events.length, 1);
  assert.equal(events[0]?.data.how, "withdrawn");
  assert.equal(events[0]?.data.item.status, "withdrawn");
  assert.equal(events[0]?.data.item.answers, undefined);
  assert.equal((await rootEntries(harness)).length, 0);
});

test("deleting a Ticket withdraws its questions onto the project stream", async (t) => {
  const harness = await openHarness(t);
  const ticketId = "tk-1234abcd";
  await addTicket(harness, ticketId);
  const question = await createRouterQuestion(
    harness,
    { ticketId, items: [{ question: "Still needed?" }] },
    BACKGROUND_CONTEXT,
  );
  await harness.commit(
    (tx) => invalidateTicketQuestionsInTx(tx, ticketId, Date.now(), "deleted"),
    BACKGROUND_CONTEXT,
  );
  const withdrawn = await readRouterQuestion(harness, question.id, BACKGROUND_CONTEXT);
  assert.equal(withdrawn?.status, "withdrawn");
  assert.equal(withdrawn?.answers, undefined);
  assert.equal((await rootEntries(harness)).length, 0);
  const onTicket = (await eventsIn(harness, `ticket:${ticketId}`)).filter(
    (event) => event.type === "question.resolved",
  );
  assert.equal(onTicket.length, 0);
  const onProject = (await resolvedEvents(harness)).filter(
    (event) => event.data.questionId === question.id,
  );
  assert.equal(onProject.length, 1);
  assert.equal(onProject[0]?.data.how, "withdrawn");
  assert.equal(onProject[0]?.ticketId, undefined);
});

test("creating a question validates its items and Ticket without side effects", async (t) => {
  const harness = await openHarness(t);
  const ticketId = "tk-1234abcd";
  await addTicket(harness, ticketId);
  const eventsBefore = (await projectEvents(harness)).length;

  await assert.rejects(createRouterQuestion(harness, { items: [] }, BACKGROUND_CONTEXT), {
    code: "invalid_message",
  });
  await assert.rejects(
    createRouterQuestion(harness, { items: [{ question: "  " }] }, BACKGROUND_CONTEXT),
    { code: "invalid_message" },
  );
  await assert.rejects(
    createRouterQuestion(
      harness,
      {
        items: [
          {
            question: "Port?",
            options: [{ label: "8080" }],
            recommended: "3000",
          },
        ],
      },
      BACKGROUND_CONTEXT,
    ),
    { code: "invalid_message" },
  );
  await assert.rejects(
    createRouterQuestion(
      harness,
      { ticketId: "tk-missing", items: [{ question: "Port?" }] },
      BACKGROUND_CONTEXT,
    ),
    { code: "ticket_not_found" },
  );
  assert.deepEqual((await pendingIndex(harness)) ?? [], []);
  assert.equal((await projectEvents(harness)).length, eventsBefore);
  assert.equal(
    (await harness.snapshot(ProjectIndexDoc, BACKGROUND_CONTEXT))?.nextQuestionSeq ?? 1,
    1,
  );
});
