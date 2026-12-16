import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { parseNoticeData } from "@eevee/protocol";
import { ProjectIndexDoc, readInboxItem } from "../src/docs.ts";
import { ProjectError } from "../src/errors.ts";
import { EventsDoc } from "../src/events.ts";
import { createInboxItem, type ResolveInboxItemInput, resolveInboxItem } from "../src/inbox-ops.ts";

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

async function projectEvents(harness: Harness) {
  return (await harness.snapshot(EventsDoc, "project", BACKGROUND_CONTEXT))?.events ?? [];
}

async function rootEntries(harness: Harness) {
  const root = await harness.root(BACKGROUND_CONTEXT);
  return (await root.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items;
}

function inboxNotices(entries: Awaited<ReturnType<typeof rootEntries>>) {
  return entries.flatMap((entry) => {
    const notice = parseNoticeData(entry.data);
    return notice?.type === "inbox_answered" || notice?.type === "inbox_dismissed" ? [notice] : [];
  });
}

async function pendingIndex(harness: Harness) {
  return (await harness.snapshot(ProjectIndexDoc, BACKGROUND_CONTEXT))?.pendingInboxIds;
}

async function resolvedEvents(harness: Harness) {
  return (await projectEvents(harness)).filter((event) => event.type === "inbox.resolved");
}

test("resolution answers a question atomically with its pending index, event and notice", async (t) => {
  const harness = await openHarness(t);
  const first = await createInboxItem(
    harness,
    {
      kind: "question",
      items: [{ question: "Which layout?" }, { question: "Add tests?" }],
    },
    BACKGROUND_CONTEXT,
  );
  const second = await createInboxItem(
    harness,
    { kind: "question", items: [{ question: "Later?" }] },
    BACKGROUND_CONTEXT,
  );
  assert.deepEqual(await pendingIndex(harness), [first.id, second.id]);

  const resolved = await resolveInboxItem(
    harness,
    first.id,
    { action: "answer", answers: ["Sections", "Yes"] },
    BACKGROUND_CONTEXT,
  );
  assert.equal(resolved.status, "answered");
  assert.ok(resolved.payload.kind === "question");
  assert.deepEqual(resolved.payload.answers, ["Sections", "Yes"]);
  assert.deepEqual(await readInboxItem(harness, first.id, BACKGROUND_CONTEXT), resolved);
  const index = await harness.snapshot(ProjectIndexDoc, BACKGROUND_CONTEXT);
  assert.equal(index?.nextInboxSeq, 3);
  assert.deepEqual(index?.pendingInboxIds, [second.id]);

  const events = await resolvedEvents(harness);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.data.how, "answered");
  assert.deepEqual(events[0]?.data.item, resolved);

  const entries = await rootEntries(harness);
  assert.equal(entries.length, 1);
  const notice = parseNoticeData(entries[0]?.data);
  assert.deepEqual(notice, {
    type: "inbox_answered",
    inboxId: first.id,
    kind: "question",
    questions: ["Which layout?", "Add tests?"],
    answers: ["Sections", "Yes"],
  });
});

test("dismissing a review preserves its subject in the notice", async (t) => {
  const harness = await openHarness(t);
  const review = await createInboxItem(
    harness,
    { kind: "review", summary: "Ship it" },
    BACKGROUND_CONTEXT,
  );

  const dismissed = await resolveInboxItem(
    harness,
    review.id,
    { action: "dismiss" },
    BACKGROUND_CONTEXT,
  );
  assert.equal(dismissed.status, "dismissed");
  assert.deepEqual(
    (await resolvedEvents(harness)).map((event) => event.data.how),
    ["dismissed"],
  );
  assert.deepEqual(inboxNotices(await rootEntries(harness)), [
    { type: "inbox_dismissed", inboxId: review.id, kind: "review", subject: "Ship it" },
  ]);
});

test("answering a failure preserves its detail in the item and sends the reply", async (t) => {
  const harness = await openHarness(t);
  const failure = await createInboxItem(
    harness,
    { kind: "failure", message: "Build failed", detail: "stack trace" },
    BACKGROUND_CONTEXT,
  );

  const acknowledged = await resolveInboxItem(
    harness,
    failure.id,
    { action: "answer", response: "Acknowledged" },
    BACKGROUND_CONTEXT,
  );
  assert.equal(acknowledged.status, "answered");
  assert.ok(acknowledged.payload.kind === "failure");
  assert.equal(acknowledged.payload.response, "Acknowledged");
  assert.equal(acknowledged.payload.detail, "stack trace");
  assert.deepEqual(
    (await resolvedEvents(harness)).map((event) => event.data.how),
    ["answered"],
  );
  assert.deepEqual(inboxNotices(await rootEntries(harness)), [
    {
      type: "inbox_answered",
      inboxId: failure.id,
      kind: "failure",
      subject: "Build failed",
      response: "Acknowledged",
    },
  ]);
});

test("resolution preserves unknown, closed and invalid answer errors without side effects", async (t) => {
  const harness = await openHarness(t);
  const question = await createInboxItem(
    harness,
    { kind: "question", items: [{ question: "Which layout?" }, { question: "Add tests?" }] },
    BACKGROUND_CONTEXT,
  );
  const review = await createInboxItem(
    harness,
    { kind: "review", summary: "Ship it" },
    BACKGROUND_CONTEXT,
  );
  const eventsBefore = (await projectEvents(harness)).length;
  const entriesBefore = (await rootEntries(harness)).length;

  const reject = (id: string, input: ResolveInboxItemInput, code: string) =>
    assert.rejects(resolveInboxItem(harness, id, input), { code });
  await reject("inb-99", { action: "answer", answers: ["A"] }, "inbox_not_found");
  await reject("inb-99", { action: "dismiss" }, "inbox_not_found");
  await reject(question.id, { action: "answer", answers: ["One"] }, "invalid_answer");
  await reject(question.id, { action: "answer", response: "Yes" }, "invalid_answer");
  await reject(review.id, { action: "answer", answers: ["Yes"] }, "invalid_answer");
  await reject(review.id, { action: "answer", response: "  " }, "invalid_answer");
  assert.deepEqual(await pendingIndex(harness), [question.id, review.id]);
  assert.equal((await readInboxItem(harness, question.id, BACKGROUND_CONTEXT))?.status, "pending");
  assert.equal((await readInboxItem(harness, review.id, BACKGROUND_CONTEXT))?.status, "pending");
  assert.equal((await projectEvents(harness)).length, eventsBefore);
  assert.equal((await rootEntries(harness)).length, entriesBefore);

  await resolveInboxItem(
    harness,
    question.id,
    { action: "answer", answers: ["Sections", "Yes"] },
    BACKGROUND_CONTEXT,
  );
  await reject(question.id, { action: "answer", answers: [] }, "inbox_closed");
  await reject(question.id, { action: "dismiss" }, "inbox_closed");
});

test("concurrent resolutions compete on the transactional status check", async (t) => {
  const harness = await openHarness(t);
  const item = await createInboxItem(
    harness,
    { kind: "failure", message: "Build failed" },
    BACKGROUND_CONTEXT,
  );

  const settled = await Promise.allSettled([
    resolveInboxItem(harness, item.id, { action: "answer", response: "Done" }, BACKGROUND_CONTEXT),
    resolveInboxItem(harness, item.id, { action: "dismiss" }, BACKGROUND_CONTEXT),
  ]);
  const fulfilled = settled.filter((result) => result.status === "fulfilled");
  const rejected = settled.filter((result) => result.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  const error = rejected[0]?.reason;
  assert.ok(error instanceof ProjectError);
  assert.equal(error.code, "inbox_closed");
  const winner = fulfilled[0]?.value;
  assert.ok(winner);
  assert.equal((await readInboxItem(harness, item.id, BACKGROUND_CONTEXT))?.status, winner.status);
  assert.deepEqual(await pendingIndex(harness), []);
  assert.equal((await resolvedEvents(harness)).length, 1);
  assert.equal(inboxNotices(await rootEntries(harness)).length, 1);
});
