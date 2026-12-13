import assert from "node:assert/strict";
import test from "node:test";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { MemoryLeafDraft } from "@eevee/memory";
import { MemoryProjection } from "../src/memory-projection.ts";
import { ticketReportHeading } from "../src/notice.ts";
import { EntryLog, paperScenario, T1, T2, T4 } from "./memory-scenario.ts";

function project(entries: readonly EntryRecord[]): {
  leaves: MemoryLeafDraft[];
  projection: MemoryProjection;
} {
  const projection = new MemoryProjection(0);
  for (const entry of entries) projection.push(entry);
  return { leaves: projection.take(), projection };
}

function replayWithRestarts(entries: readonly EntryRecord[], chunk: number): MemoryLeafDraft[] {
  const leaves: MemoryLeafDraft[] = [];
  let cursor = 0;
  let scanned = 0;
  while (scanned < entries.length) {
    const projection = new MemoryProjection(cursor);
    for (const entry of entries.slice(cursor, Math.min(entries.length, scanned + chunk)))
      projection.push(entry);
    leaves.push(...projection.take());
    cursor = projection.cursorEntryId;
    scanned = projection.scannedEntryId;
  }
  return leaves;
}

const texts = (leaves: readonly MemoryLeafDraft[]) => leaves.map((leaf) => leaf.text);

test("the paper scenario projects to its golden leaves and keeps the trailing turn staged", () => {
  const { log, expected, trailing } = paperScenario();
  const { leaves, projection } = project(log.entries);
  assert.deepEqual(
    leaves.map(({ source, text, ticketIds }) => ({ source, text, ticketIds })),
    expected,
  );
  assert.equal(leaves[1]?.at, log.entries[1]?.model?.[0]?.timestamp);
  assert.deepEqual(leaves[4]?.report, { status: "review", conversationId: 10 });
  assert.equal(leaves[14]?.inboxId, "inb-1");
  assert.equal(projection.pendingBefore(Number.MAX_SAFE_INTEGER)?.text, trailing);
  assert.ok(projection.cursorEntryId < log.entries.length);

  for (const chunk of [1, 2, 3, 7, 50])
    assert.deepEqual(replayWithRestarts(log.entries, chunk), leaves, `chunk ${chunk}`);
});

test("a full retry drops the regenerated reply and later turns stay intact", () => {
  const log = new EntryLog();
  log.user("first question");
  log.assistant(["first answer"]);
  log.user("second question");
  const draft = log.toolTurn("draft answer", ["read"]);
  const final = log.assistant(["old final answer"]);
  log.retry([
    { target: draft.id, action: "omit" },
    { target: draft.id + 1, action: "omit" },
    { target: final.id, action: "omit" },
  ]);
  log.assistant(["new answer"]);
  log.user("thanks");
  assert.deepEqual(texts(project(log.entries).leaves), [
    "first question",
    "first answer",
    "second question",
    "new answer",
    "thanks",
  ]);
});

test("a retry after compaction replaces the reply without republishing the prompt", () => {
  const log = new EntryLog();
  log.user("question that gets compacted");
  log.assistant(["early thought"]);
  const kept = log.toolTurn("kept reply", ["bash"]);
  const last = log.assistant(["kept final"]);
  log.compaction(kept.id);
  log.retry([
    {
      target: kept.id,
      action: "replace",
      messages: [{ role: "user", content: "question that gets compacted", timestamp: 1 }],
    },
    { target: kept.id + 1, action: "omit" },
    { target: last.id, action: "omit" },
  ]);
  log.assistant(["regenerated"]);
  log.user("next");
  const { leaves } = project(log.entries);
  assert.deepEqual(texts(leaves), [
    "question that gets compacted",
    "early thought",
    "regenerated",
    "next",
  ]);
  assert.deepEqual(replayWithRestarts(log.entries, 2), leaves);
});

test("compaction splits a staged turn at firstKept and reset seals while numbering continues", () => {
  const log = new EntryLog();
  log.user("long task");
  log.toolTurn("step one", ["bash"]);
  const second = log.toolTurn("step two", ["bash"]);
  log.toolTurn("step three", ["bash"]);
  const projection = new MemoryProjection(0);
  for (const entry of log.entries) projection.push(entry);
  assert.equal(projection.pendingBefore(second.id)?.text, "step one");
  log.compaction(second.id);
  log.reset();
  log.user("after reset");
  for (const entry of log.entries) projection.push(entry);
  assert.deepEqual(texts(projection.take()), [
    "long task",
    "step one",
    "step two\n\nstep three",
    "after reset",
  ]);
});

test("entries after the compaction head can still be retried away", () => {
  const log = new EntryLog();
  log.user("task");
  log.toolTurn("before cut", ["bash"]);
  const after = log.toolTurn("after cut", ["bash"]);
  log.compaction(after.id);
  log.retry([{ target: after.id, action: "omit" }]);
  log.assistant(["retried"]);
  log.dateAnchor("2026-12-03");
  log.taskNotification();
  assert.deepEqual(texts(project(log.entries).leaves), ["task", "before cut", "retried"]);
});

test("batched reports split by block even when bodies contain separators", () => {
  const log = new EntryLog();
  const bodyA = "第一份报告\n\n---\n\n正文里有分隔线 𝄞";
  const bodyB = `第二份提到 ${T4}`;
  log.reports([
    { ticketId: T1, status: "review", body: bodyA, conversationId: 3, answerEntryId: 9 },
    { ticketId: T2, status: "blocked", body: bodyB, conversationId: 4 },
  ]);
  const { leaves } = project(log.entries);
  assert.deepEqual(
    leaves.map(({ sourceKey, text, ticketIds, report }) => ({
      sourceKey,
      text,
      ticketIds,
      report,
    })),
    [
      {
        sourceKey: "1:0",
        text: `${ticketReportHeading({ ticketId: T1, status: "review" })}\n\n${bodyA}`,
        ticketIds: [T1],
        report: { status: "review", conversationId: 3, answerEntryId: 9 },
      },
      {
        sourceKey: "1:1",
        text: `${ticketReportHeading({ ticketId: T2, status: "blocked" })}\n\n${bodyB}`,
        ticketIds: [T2, T4],
        report: { status: "blocked", conversationId: 4 },
      },
    ],
  );
});

test("batched reports whose blocks do not match fall back to heading lines", () => {
  const log = new EntryLog();
  log.notice("one merged string", {
    type: "ticket_reports",
    reports: [
      { type: "ticket_report", ticketId: T1, status: "review", conversationId: 2 },
      { type: "ticket_report", ticketId: T2, status: "failed", conversationId: 3, title: "Plot" },
    ],
  });
  assert.deepEqual(texts(project(log.entries).leaves), [
    `Ticket ${T1} [review]: (report text unavailable)`,
    `Ticket ${T2} [failed] Plot: (report text unavailable)`,
  ]);
});

test("attachments become placeholders and failed generations are skipped", () => {
  const log = new EntryLog();
  log.user([
    { type: "image", data: "AAAA", mimeType: "image/png" },
    {
      type: "text",
      text: '<file name="a.md" path="docs/a.md" type="text/markdown" size="3">\nabc\n</file>',
    },
    { type: "text", text: "see attached" },
  ]);
  log.assistant(["partial"], { stopReason: "error" });
  log.assistant(["aborted"], { stopReason: "aborted" });
  log.assistant(["answer"]);
  log.user("ok");
  assert.deepEqual(texts(project(log.entries).leaves), [
    "[image]\n[file: docs/a.md]\nsee attached",
    "answer",
    "ok",
  ]);
});

test("a page of pure tool calls advances the cursor without leaves", () => {
  const log = new EntryLog();
  log.user("investigate");
  for (let i = 0; i < 25; i++) log.toolTurn(undefined, ["read"]);
  const { leaves, projection } = project(log.entries);
  assert.deepEqual(texts(leaves), ["investigate"]);
  assert.equal(projection.cursorEntryId, log.entries.length);
  assert.equal(projection.pendingBefore(Number.MAX_SAFE_INTEGER), undefined);
});
