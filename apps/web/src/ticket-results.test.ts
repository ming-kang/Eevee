import assert from "node:assert/strict";
import { test } from "node:test";
import type { EeveeEvent, TicketResultSummary } from "@eevee/protocol";
import { buildTimeline } from "./project-events-core.ts";
import {
  earlierSpecVersion,
  mergeTicketResultPage,
  ticketResultRun,
  ticketResultsOutsideTimeline,
  ticketResultUnavailable,
} from "./ticket-results-core.ts";

const ticketId = "tk-0a1b2c3d";
const ended = (run: number, seq: number): EeveeEvent =>
  ({
    v: 1,
    seq,
    at: run * 1_000,
    type: "run.ended",
    ticketId,
    run,
    data: { outcome: "review", durationMs: 10 },
  }) as EeveeEvent;

const summary = (run: number): TicketResultSummary => ({
  run,
  conversationId: 1,
  at: run * 1_000,
  outcome: "review",
  preview: `Report ${run}`,
  editedCount: 0,
});

test("an old timeline event targets its own run without a duplicate in earlier results", () => {
  const timeline = buildTimeline([ended(2, 2), ended(1, 1)]);
  const oldRun = timeline.find((group) => group.run === 1);
  const oldEnded = oldRun?.items.find(
    (item) => item.kind === "event" && item.event.type === "run.ended",
  );
  assert.ok(oldEnded);
  const run = ticketResultRun(oldEnded);
  assert.ok(run !== undefined);
  assert.equal(run, 1);

  assert.deepEqual(
    ticketResultsOutsideTimeline([summary(2), summary(1)], [ended(2, 2), ended(1, 1)]),
    [],
  );
});

test("retained result pagination remains available when timeline events were trimmed", () => {
  const firstPage = { results: [summary(4), summary(3)], more: true };
  const secondPage = { results: [summary(2), summary(1)], more: false };
  let page = mergeTicketResultPage({ results: [] }, firstPage);
  assert.equal(page.more, true);
  assert.equal(page.results.at(-1)?.run, 3);
  assert.deepEqual(
    ticketResultsOutsideTimeline(page.results, [ended(4, 4)]).map((item) => item.run),
    [3],
  );

  page = mergeTicketResultPage(page, secondPage);
  assert.equal(page.more, false);
  assert.deepEqual(
    page.results.map((item) => item.run),
    [4, 3, 2, 1],
  );
  assert.deepEqual(
    ticketResultsOutsideTimeline(page.results, []).map((item) => item.run),
    [4, 3, 2, 1],
  );
  assert.equal(page.results.at(-1)?.run, 1);

  const deduplicated = mergeTicketResultPage(page, { results: [summary(2)], more: false });
  assert.deepEqual(
    deduplicated.results.map((item) => item.run),
    [4, 3, 2, 1],
  );
});

test("reports recorded against different requirements are flagged including version 1", () => {
  assert.equal(earlierSpecVersion(1, 2), 1);
  assert.equal(earlierSpecVersion(2, 2), undefined);
  assert.equal(earlierSpecVersion(3, 2), 3);
  assert.equal(earlierSpecVersion(undefined, 2), undefined);
  assert.equal(earlierSpecVersion(2, undefined), undefined);
});

test("missing historical text has an explicit reason without treating empty text as unknown", () => {
  assert.equal(ticketResultUnavailable({ outcome: "review" }), "missing");
  assert.equal(ticketResultUnavailable({ outcome: "failed" }), "failed");
  assert.equal(ticketResultUnavailable({ outcome: "stopped" }), "stopped");
  assert.equal(ticketResultUnavailable({ outcome: "review", text: "" }), undefined);
});
