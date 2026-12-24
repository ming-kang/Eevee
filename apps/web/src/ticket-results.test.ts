import assert from "node:assert/strict";
import { test } from "node:test";
import { type TicketEvent, type TicketEventOf, WorkerId } from "@eevee/protocol";
import { buildTimeline, timelineItemTarget } from "./project-events-core.ts";
import {
  earlierSpecVersion,
  endedWithoutReply,
  replyRecord,
  replyRecordView,
} from "./ticket-results-core.ts";

const workerId = WorkerId.from(7);
const ended = (seq: number, data: TicketEventOf<"run.ended">["data"]): TicketEvent => ({
  seq,
  at: seq * 1_000,
  type: "run.ended",
  workerId,
  data,
});

test("a reply opens at its own turn, and a Worker without one has no record to open", () => {
  assert.deepEqual(replyRecord({ id: workerId, reply: { entryId: 81, specVersion: 1 } }), {
    kind: "record",
    workerId,
    entryId: 81,
  });
  assert.equal(replyRecord({ id: workerId }), undefined);
});

test("the saved record starts with the exact final reply and pages backwards in its conversation", () => {
  const target = { kind: "record", workerId, entryId: 120 } as const;
  const last = { id: 120, conversationId: 7, kind: "message" };
  const first = { ...last, id: 96 };
  const entries = [last, first];
  const view = replyRecordView(target, {
    entries: [...entries, { ...first, id: 72 }],
    nextCursor: "more",
  });
  assert.deepEqual(view?.entries, [first, last]);
  assert.equal(view?.before, 72);
  assert.equal(replyRecordView(target, { entries })?.before, undefined);
  assert.equal(replyRecordView(target, { entries: [] }), null);
  assert.equal(replyRecordView(target, { entries: [first] }), null);
  assert.equal(replyRecordView(target, { entries: [last, { ...first, conversationId: 9 }] }), null);
});

test("timeline replies open the exact turn even after the same Worker replies again", () => {
  const events = [41, 82].map((entryId, i) => ended(i + 1, { outcome: "replied", entryId }));
  const items = buildTimeline(events)[0]?.items ?? [];
  assert.deepEqual(items.map(timelineItemTarget), [
    { kind: "record", workerId, entryId: 41 },
    { kind: "record", workerId, entryId: 82 },
  ]);
  assert.deepEqual(items.map(endedWithoutReply), [undefined, undefined]);
});

test("a run that ended without a reply leads to its Worker's result", () => {
  const [item] =
    buildTimeline([ended(1, { outcome: "failed", reason: "timeout" })])[0]?.items ?? [];
  assert.ok(item);
  assert.equal(timelineItemTarget(item), undefined);
  assert.equal(endedWithoutReply(item), workerId);
});

test("reports recorded against different requirements are flagged including version 1", () => {
  assert.equal(earlierSpecVersion(1, 2), 1);
  assert.equal(earlierSpecVersion(2, 2), undefined);
  assert.equal(earlierSpecVersion(3, 2), 3);
  assert.equal(earlierSpecVersion(undefined, 2), undefined);
  assert.equal(earlierSpecVersion(2, undefined), undefined);
});
