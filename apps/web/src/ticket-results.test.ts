import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type EeveeEvent,
  isReport,
  type ProjectChange,
  type ProjectState,
  TICKET_RESULT_PAGE_SIZE,
  TicketId,
  type TicketResultSummary,
  WorkerId,
} from "@eevee/protocol";
import { buildTimeline, timelineItemTarget } from "./project-events-core.ts";
import { projectA } from "./test-projects.ts";
import {
  earlierSpecVersion,
  hasEarlierResults,
  loadTicketResultRange,
  mergeTicketResultPage,
  reportRecordView,
  reportSummaryText,
  reportTranscript,
  resolveTicketResult,
  ticketResultOutcomeLabel,
  ticketResultsOutsideTimeline,
  ticketResultsStale,
  ticketResultUnavailable,
  ticketResultWorker,
} from "./ticket-results-core.ts";

const ticketId = TicketId.from(1);
const ended = (run: number, seq: number): EeveeEvent => ({
  v: 1,
  seq,
  at: run * 1_000,
  type: "run.ended",
  ticketId,
  dispatchNo: run,
  workerId: WorkerId.from(run),
  data: { outcome: "review", durationMs: 10 },
});

const summary = (run: number): TicketResultSummary => ({
  dispatchNo: run,
  workerId: WorkerId.from(run),
  at: run * 1_000,
  outcome: "review",
  preview: `Report ${run}`,
  editedCount: 0,
});

test("the timeline mentions earlier results only when there are some to show", () => {
  const idle = { visible: 0, more: false };
  assert.equal(hasEarlierResults(idle), false);
  assert.equal(hasEarlierResults({ ...idle, visible: 1 }), true);
  assert.equal(hasEarlierResults({ ...idle, more: true }), true);
  assert.equal(
    hasEarlierResults({ ...idle, error: { text: "Can’t reach Eevee.", offline: true } }),
    true,
  );
});

test("raw results are readable in result view while only saved replies resolve as reports", () => {
  const workerId = WorkerId.from(42);
  const failed = { ...summary(2), workerId, outcome: "failed" as const, editedPaths: [] };
  assert.equal(resolveTicketResult(failed, workerId, "result"), failed);
  assert.equal(resolveTicketResult(failed, workerId, "report"), null);
  assert.equal(resolveTicketResult({ ...failed, text: "not submitted" }, workerId, "report"), null);
  assert.equal(resolveTicketResult(failed, WorkerId.from(2), "result"), null);
  const raw = {
    ...summary(2),
    workerId,
    entryRef: { conversationId: 42, entryId: 123 },
    text: "latest raw reply",
    editedPaths: [],
  };
  assert.equal(resolveTicketResult(raw, workerId, "result"), raw);
  assert.equal(resolveTicketResult(raw, workerId, "report"), null);
  assert.equal(isReport(raw), false);
  assert.equal(ticketResultOutcomeLabel(raw), "Reply received");
  assert.equal(ticketResultOutcomeLabel({ outcome: "review" }), "Run ended");
  assert.equal(ticketResultOutcomeLabel({ outcome: "blocked" }), "Blocked");
  const report = { ...raw, description: "Verified reply" };
  assert.equal(isReport(report), true);
  assert.equal(ticketResultOutcomeLabel(report), "Report saved");
  assert.equal(resolveTicketResult(report, workerId, "report"), report);
  const blockedReply = { ...report, outcome: "blocked" as const };
  assert.equal(isReport(blockedReply), false);
  assert.equal(resolveTicketResult(blockedReply, workerId, "report"), null);
  assert.equal(
    resolveTicketResult(
      { ...report, entryRef: { conversationId: 2, entryId: 123 } },
      workerId,
      "report",
    ),
    null,
  );
});

test("reverse completion sorts by dispatch order; timeline membership uses the exact Worker", () => {
  const first = { ...summary(1), workerId: WorkerId.from(98), at: 200 };
  const second = { ...summary(2), workerId: WorkerId.from(42), at: 100 };
  const { results } = mergeTicketResultPage(
    { results: [second] },
    { results: [first], more: false },
  );
  assert.deepEqual(results, [second, first]);
  assert.deepEqual(
    ticketResultsOutsideTimeline(results, [{ ...ended(2, 1), workerId: second.workerId }]),
    [first],
  );
  assert.deepEqual(ticketResultsOutsideTimeline(results, [ended(2, 1)]), results);
});

test("report links stay bound to the original conversation and final reply, never the latest run", () => {
  const record = { ...summary(1), entryRef: { conversationId: 1, entryId: 81 } };
  assert.deepEqual(reportTranscript(record), {
    kind: "record",
    workerId: WorkerId.from(1),
    entryId: 81,
  });
  assert.equal(reportTranscript(summary(2)), undefined);
  assert.equal(reportTranscript({ ...record, workerId: WorkerId.from(2) }), undefined);
});

test("the saved record starts with the exact final reply and pages backwards in its conversation", () => {
  const target = { kind: "record", workerId: WorkerId.from(7), entryId: 120 } as const;
  const last = { id: 120, conversationId: 7, kind: "message" };
  const first = { ...last, id: 96 };
  const entries = [last, first];
  const view = reportRecordView(target, {
    entries: [...entries, { ...first, id: 72 }],
    nextCursor: "more",
  });
  assert.deepEqual(view?.entries, [first, last]);
  assert.equal(view?.before, 72);
  assert.equal(reportRecordView(target, { entries })?.before, undefined);
  assert.equal(reportRecordView(target, { entries: [] }), null);
  assert.equal(reportRecordView(target, { entries: [first] }), null);
  assert.equal(
    reportRecordView(target, { entries: [last, { ...first, conversationId: 9 }] }),
    null,
  );
});

test("timeline replies open the exact turn even after the same Worker replies again", () => {
  const workerId = WorkerId.from(7);
  const events = [41, 82].map(
    (entryId, i): EeveeEvent => ({
      ...ended(7, i + 1),
      type: "run.ended",
      data: { outcome: "review", durationMs: 12, replyRef: { conversationId: 7, entryId } },
    }),
  );
  const items = buildTimeline(events)[0]?.items ?? [];
  assert.deepEqual(items.map(timelineItemTarget), [
    { kind: "record", workerId, entryId: 41 },
    { kind: "record", workerId, entryId: 82 },
  ]);
  assert.deepEqual(items.map(ticketResultWorker), [undefined, undefined]);
});

test("an old timeline event targets its own run without a duplicate in earlier results", () => {
  const timeline = buildTimeline([ended(2, 2), ended(1, 1)]);
  const oldRun = timeline.find((group) => group.dispatchNo === 1);
  const oldEnded = oldRun?.items.find(
    (item) => item.kind === "event" && item.event.type === "run.ended",
  );
  assert.ok(oldEnded);
  const run = ticketResultWorker(oldEnded);
  assert.ok(run !== undefined);
  assert.equal(run, WorkerId.from(1));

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
  assert.equal(page.results.at(-1)?.dispatchNo, 3);
  assert.deepEqual(
    ticketResultsOutsideTimeline(page.results, [ended(4, 4)]).map((item) => item.dispatchNo),
    [3],
  );

  page = mergeTicketResultPage(page, secondPage);
  assert.equal(page.more, false);
  assert.deepEqual(
    page.results.map((item) => item.dispatchNo),
    [4, 3, 2, 1],
  );
  assert.deepEqual(
    ticketResultsOutsideTimeline(page.results, []).map((item) => item.dispatchNo),
    [4, 3, 2, 1],
  );
  assert.equal(page.results.at(-1)?.dispatchNo, 1);

  const deduplicated = mergeTicketResultPage(page, { results: [summary(2)], more: false });
  assert.deepEqual(
    deduplicated.results.map((item) => item.dispatchNo),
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
  assert.equal(
    ticketResultUnavailable({
      outcome: "review",
      entryRef: { conversationId: 1, entryId: 1 },
      text: "",
    }),
    undefined,
  );
});

test("report descriptions prefer Router text and fall back to Worker titles or previews", () => {
  const base = summary(3);
  assert.equal(
    reportSummaryText({ ...base, description: " Fix input ", workerTitle: "Input" }),
    "Fix input",
  );
  assert.equal(reportSummaryText({ ...base, description: "  ", workerTitle: "Input" }), "Input");
  assert.equal(reportSummaryText(base), "Report 3");
  assert.equal(
    reportSummaryText({
      ...summary(1),
      preview: undefined,
      failure: { reason: "boom" },
    }),
    "boom",
  );
});

test("ticket result views refresh only on snapshots and changes affecting their ticket results", () => {
  const state: ProjectState = {
    projectId: projectA,
    seq: 4,
    router: { activity: "idle" },
    counts: {
      runningTickets: 0,
      totalTickets: 0,
      pendingQuestions: 0,
      totalQuestions: 0,
      blockedTickets: 0,
      openTickets: 0,
    },
    tickets: [],
    questions: [],
  };
  const change = (partial: Partial<ProjectChange> = {}): ProjectChange => ({
    previousSeq: 4,
    seq: 5,
    tickets: [],
    removedTicketIds: [],
    questions: [],
    timelines: [],
    results: [],
    routerTasks: false,
    ...partial,
  });
  assert.equal(ticketResultsStale({ type: "snapshot", state }, ticketId), true);
  assert.equal(
    ticketResultsStale({ type: "change", change: change({ results: [ticketId] }) }, ticketId),
    true,
  );
  assert.equal(
    ticketResultsStale(
      { type: "change", change: change({ results: [TicketId.from(2)] }) },
      ticketId,
    ),
    false,
  );
  assert.equal(
    ticketResultsStale(
      {
        type: "change",
        change: change({
          timelines: [ticketId],
          removedTicketIds: [ticketId],
          routerTasks: true,
          router: { activity: "running" },
        }),
      },
      ticketId,
    ),
    false,
  );
});

test("re-fetched result pages overwrite descriptions and saved outcomes while keeping older loaded runs", () => {
  const existing = {
    results: [
      summary(3),
      { ...summary(2), description: "Old", entryRef: { conversationId: 2, entryId: 10 } },
      summary(1),
    ],
  };
  const refreshed = mergeTicketResultPage(existing, {
    results: [
      summary(4),
      { ...summary(2), description: "Verified", entryRef: { conversationId: 2, entryId: 10 } },
    ],
    more: true,
  });
  assert.deepEqual(
    refreshed.results.map((item) => [item.dispatchNo, item.description, isReport(item)]),
    [
      [4, undefined, false],
      [3, undefined, false],
      [2, "Verified", true],
      [1, undefined, false],
    ],
  );
  assert.equal(refreshed.more, true);
});

test("refreshing loaded result pages keeps late reports and only fetches the displayed range", async () => {
  const initialCalls: Array<{ before?: number; limit?: number }> = [];
  const initial = await loadTicketResultRange((query) => {
    initialCalls.push(query);
    return Promise.resolve({ results: [summary(2), summary(1)], more: true });
  });
  assert.deepEqual(initialCalls, [{ limit: TICKET_RESULT_PAGE_SIZE }]);
  assert.equal(TICKET_RESULT_PAGE_SIZE, 20);
  assert.equal(initial.more, true);

  const calls: Array<{ before?: number; limit?: number }> = [];
  const pages = [
    { results: [summary(6), summary(5), summary(4)], more: true },
    { results: [summary(3), summary(2)], more: true },
    { results: [summary(1)], more: false },
  ];
  const range = await loadTicketResultRange(
    (query) => {
      calls.push(query);
      return Promise.resolve(pages[calls.length - 1] ?? { results: [], more: false });
    },
    { floor: 2 },
  );
  assert.deepEqual(
    range.results.map((item) => item.dispatchNo),
    [6, 5, 4, 3, 2],
  );
  assert.equal(range.more, true);
  assert.deepEqual(calls, [
    { limit: TICKET_RESULT_PAGE_SIZE },
    { limit: TICKET_RESULT_PAGE_SIZE, before: 4 },
  ]);
});

test("refreshing a full first page does not expose another page when one report arrives", async () => {
  const results = Array.from({ length: 40 }, (_, i) => summary(41 - i));
  const page = await loadTicketResultRange(
    async ({ before }) => ({
      results: before ? results.slice(20) : results.slice(0, 20),
      more: !before,
    }),
    { floor: 21 },
  );
  assert.equal(page.more, true);
  assert.equal(page.results.at(-1)?.dispatchNo, 21);
  assert.equal(page.results.length, 21);
});

test("a stalled result cursor stops range refresh instead of looping forever", async () => {
  const calls: Array<{ before?: number; limit?: number }> = [];
  const stalled = await loadTicketResultRange(
    (query) => {
      calls.push(query);
      return Promise.resolve({ results: [summary(5)], more: true });
    },
    { floor: 1 },
  );
  assert.equal(calls.length, 2);
  assert.deepEqual(
    stalled.results.map((item) => item.dispatchNo),
    [5],
  );
});
