import assert from "node:assert/strict";
import { test } from "node:test";
import type { TicketResultSummary, TicketWorker } from "@eevee/protocol";
import {
  COMPLETION_PAGE_SIZE,
  type CompletionTicket,
  completionBasis,
  completionConflict,
  completionEvidence,
  completionPayload,
  completionRequiresRecheck,
  defaultCompletionRuns,
  hasDelivery,
  loadCompletionResults,
  needsCompletionConfirmation,
  unresolvedAssignments,
} from "./ticket-completion-core.ts";

const worker = (
  conversationId: number,
  n: number,
  title: string,
  status: TicketWorker["status"] = "review",
): TicketWorker => ({
  n,
  conversationId,
  title,
  status,
  cwd: "/work",
  startedAt: 1,
  updatedAt: 1,
});

const result = (
  run: number,
  conversationId: number,
  specVersion: number | undefined,
  outcome: TicketResultSummary["outcome"] = "review",
  preview = `Report ${run}`,
  accepted: boolean | null = outcome === "review" ? true : null,
): TicketResultSummary => ({
  run,
  conversationId,
  at: run * 1_000,
  outcome,
  editedCount: 0,
  preview,
  ...(specVersion === undefined ? {} : { specVersion }),
  ...(accepted === null ? {} : { accepted }),
});

const ticket = (
  specVersion: number,
  workers: readonly TicketWorker[],
  closedThrough?: number,
): CompletionTicket => ({
  specVersion,
  workers: [...workers],
  ...(closedThrough === undefined ? {} : { closedThrough }),
});

test("preselects approved reports on current requirements and allows choosing a subset", () => {
  const current = ticket(2, [worker(11, 3, "A"), worker(22, 4, "B")]);
  const evidence = completionEvidence([result(4, 22, 2), result(3, 11, 2)], current);
  assert.equal(evidence[0]?.workerTitle, "B");
  assert.equal(evidence[0]?.preview, "Report 4");
  assert.deepEqual(defaultCompletionRuns(evidence), [4, 3]);
  assert.deepEqual(completionPayload(evidence, [4], false, 7), {
    status: "done",
    expectedRevision: 7,
    acceptance: { runs: [4] },
  });
  assert.deepEqual(completionPayload(evidence, [4, 3], false, 7), {
    status: "done",
    expectedRevision: 7,
    acceptance: { runs: [3, 4] },
  });
  assert.equal(completionPayload(evidence, [], false, 7), undefined);
});

test("pending and rejected reports cannot be cited or bypassed by manual close", () => {
  const current = ticket(2, [worker(11, 4, "A"), worker(22, 3, "B"), worker(33, 2, "C")]);
  const results = [
    result(4, 11, 2, "review", "Pending", null),
    result(3, 22, 2, "review", "Rejected", false),
    result(2, 33, 2, "review", "Accepted", true),
    result(1, 44, 2, "blocked"),
  ];
  const evidence = completionEvidence(results, current);
  assert.deepEqual(
    evidence.map(({ run, accepted }) => [run, accepted]),
    [[2, true]],
  );
  assert.equal(hasDelivery(results, current), true);
  assert.deepEqual(completionPayload(evidence, [2], false, 7, true), {
    status: "done",
    expectedRevision: 7,
    acceptance: { runs: [2] },
  });

  const pendingOnly = completionEvidence(results.slice(0, 1), current);
  assert.deepEqual(pendingOnly, []);
  assert.equal(completionPayload(pendingOnly, [], false, 7, true), undefined);

  const rejectedOnly = completionEvidence(results.slice(1, 2), current);
  const blocked = hasDelivery(results.slice(1, 2), current);
  assert.equal(blocked, true);
  assert.equal(completionPayload(rejectedOnly, [], false, 7, blocked), undefined);
});

test("a partial delivery still surfaces current blockers but not prior failures", () => {
  const workers = [worker(11, 1, "A", "failed"), worker(22, 2, "B", "blocked"), worker(33, 3, "C")];
  assert.deepEqual(
    unresolvedAssignments(ticket(2, workers, 1)).map((w) => w.title),
    ["B"],
  );
});

test("older requirements are not preselected and require explicit recheck", () => {
  const current = ticket(3, [worker(11, 2, "A"), worker(22, 3, "B"), worker(33, 1, "C")]);
  const evidence = completionEvidence(
    [result(3, 22, 3), result(2, 11, 2), result(1, 33, undefined)],
    current,
  );
  assert.deepEqual(
    evidence.map(({ run, staleRequirements, recommended }) => [
      run,
      staleRequirements,
      recommended,
    ]),
    [
      [3, false, true],
      [2, true, false],
      [1, true, false],
    ],
  );
  assert.deepEqual(defaultCompletionRuns(evidence), [3]);
  assert.equal(completionRequiresRecheck(evidence, [3]), false);
  assert.equal(completionRequiresRecheck(evidence, [2]), true);
  assert.equal(completionPayload(evidence, [2], false, 9), undefined);
  assert.deepEqual(completionPayload(evidence, [2], true, 9), {
    status: "done",
    expectedRevision: 9,
    acceptance: { runs: [2], rechecked: true },
  });
  assert.deepEqual(completionPayload(evidence, [1, 3], true, 9), {
    status: "done",
    expectedRevision: 9,
    acceptance: { runs: [1, 3], rechecked: true },
  });
  assert.deepEqual(completionPayload(evidence, [3], true, 9), {
    status: "done",
    expectedRevision: 9,
    acceptance: { runs: [3] },
  });
});

test("a large selection must fit in a single acceptance", () => {
  const reports = Array.from({ length: 101 }, (_, i) => result(i + 1, i + 11, 1));
  const evidence = completionEvidence(reports, ticket(1, [worker(11, 101, "A")]));
  assert.equal(
    completionPayload(
      evidence,
      reports.map((r) => r.run),
      false,
      8,
    ),
    undefined,
  );
});

test("no successful report closes manually without fabricated acceptance", () => {
  const current = ticket(2, [worker(11, 2, "A", "failed")]);
  const evidence = completionEvidence(
    [result(2, 11, 2, "failed"), result(1, 11, 2, "blocked")],
    current,
  );
  assert.deepEqual(evidence, []);
  assert.deepEqual(defaultCompletionRuns(evidence), []);
  assert.deepEqual(completionPayload(evidence, [], false, 5), {
    status: "done",
    expectedRevision: 5,
  });
  assert.deepEqual(completionPayload(evidence, [1], true, 5), {
    status: "done",
    expectedRevision: 5,
  });
});

test("reopening ignores reports accepted before closedThrough", () => {
  const current = ticket(2, [worker(11, 3, "A")], 2);
  const evidence = completionEvidence(
    [result(3, 11, 2), result(2, 11, 2), result(1, 11, 2)],
    current,
  );
  assert.deepEqual(
    evidence.map(({ run }) => run),
    [3],
  );
  assert.deepEqual(completionPayload(evidence, defaultCompletionRuns(evidence), false, 8), {
    status: "done",
    expectedRevision: 8,
    acceptance: { runs: [3] },
  });
  assert.equal(hasDelivery([result(2, 11, 2, "review", "Old", null)], current), false);
  const reopenedWithoutDelivery = completionEvidence([result(2, 11, 2), result(1, 11, 2)], current);
  assert.deepEqual(reopenedWithoutDelivery, []);
  assert.deepEqual(completionPayload(reopenedWithoutDelivery, [], false, 8), {
    status: "done",
    expectedRevision: 8,
  });
});

test("stale click source cannot widen authorization after the ticket changes", () => {
  const basis = completionBasis("demo", { id: "tk-1", revision: 4, specVersion: 2 });
  assert.deepEqual(basis, {
    projectId: "demo",
    ticketId: "tk-1",
    revision: 4,
    specVersion: 2,
  });
  assert.equal(completionConflict({ revision: 4, specVersion: 2 }, basis), false);
  assert.equal(completionConflict({ revision: 5, specVersion: 2 }, basis), true);
  assert.equal(completionConflict({ revision: 4, specVersion: 3 }, basis), true);
  assert.equal(needsCompletionConfirmation({ status: "draft" }), false);
  assert.equal(needsCompletionConfirmation({ status: "draft", run: { n: 1 } }), true);
  assert.equal(needsCompletionConfirmation({ status: "review" }), true);
});

test("result paging follows before until the prior close or the last page", async () => {
  const calls: Array<{ before?: number; limit?: number }> = [];
  const pages = [
    { results: [result(5, 11, 2), result(4, 11, 2)], more: true },
    { results: [result(3, 11, 2), result(2, 11, 2)], more: true },
    { results: [result(1, 11, 2)], more: false },
  ];
  const loaded = await loadCompletionResults((query) => {
    calls.push(query);
    return Promise.resolve(pages[calls.length - 1] ?? { results: [], more: false });
  }, 2);
  assert.deepEqual(
    loaded.map(({ run }) => run),
    [5, 4, 3, 2],
  );
  assert.deepEqual(calls, [
    { limit: COMPLETION_PAGE_SIZE },
    { limit: COMPLETION_PAGE_SIZE, before: 4 },
  ]);

  const all = await loadCompletionResults(
    () => Promise.resolve({ results: [result(2, 11, 2), result(1, 11, 2)], more: false }),
    0,
  );
  assert.deepEqual(
    all.map(({ run }) => run),
    [2, 1],
  );
});
