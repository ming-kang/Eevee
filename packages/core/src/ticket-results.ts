import type { Context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type ConversationId,
  type DocumentReader,
  defineDocFamily,
  type EntryId,
  type Harness,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  clipText,
  formatReportId,
  REPORT_DESCRIPTION_CHARS,
  REPORT_PREVIEW_CHARS,
  ReportDescriptionSchema,
  type RunFailureSummary,
  TICKET_RESULT_PAGE_SIZE,
  type TicketAcceptance,
  type TicketAcceptancesQuery,
  type TicketAcceptancesResponse,
  type TicketResult,
  type TicketResultSummary,
  type TicketResultsQuery,
  type TicketResultsResponse,
  validateWithSchema,
} from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, TicketsDoc, type WorkerRunState } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { appendEvents, type TicketEventDraft } from "./events.ts";
import { assertExpectedRevision, bumpRevision } from "./revision.ts";
import { readWorkerEdits } from "./worker-edits.ts";

type StoredResult = Omit<TicketResult, "text" | "editedCount" | "reportId">;

export const TicketResultsDoc = defineDocFamily<
  { results: StoredResult[]; acceptances: TicketAcceptance[] },
  null
>({
  kind: "eevee.ticket-results",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ results: [], acceptances: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

export type WorkerResult =
  | { outcome: "review" | "blocked"; text: string; entryId: number }
  | { outcome: "failed"; failure: RunFailureSummary }
  | { outcome: "stopped" };

export async function settleTicketRunInTx(
  tx: Tx,
  ticket: StoredTicket,
  run: StoredWorker,
  state: WorkerRunState,
  at: number,
  result: WorkerResult,
): Promise<TicketEventDraft> {
  const by = state.stopBy;
  const doc = await tx.doc(TicketResultsDoc, ticket.id, null);
  if (run.status !== "running" && run.status !== "stopping")
    throw new ProjectError("ticket_busy", "Worker already settled.");
  const conversationId = run.conversationId as ConversationId;
  const { outcome } = result;
  const delivered = "text" in result;
  if (delivered) {
    if (state.specVersionRead === undefined)
      throw new Error("A Worker cannot report before receiving a Ticket brief.");
    run.reportSpecVersion = state.specVersionRead;
  }
  if (outcome === "failed") run.failure = { ...result.failure };
  const entryRef = delivered ? { conversationId, entryId: result.entryId } : undefined;
  const preview = delivered ? clipText(result.text, REPORT_PREVIEW_CHARS) : undefined;
  let editedPaths = state.editedPaths ?? [];
  if (!delivered && state.runStartedAt !== undefined) {
    editedPaths = await readWorkerEdits((cursor) =>
      tx.scanEntries({ conversationId, order: "ascending" }, 64, cursor),
    );
  }
  const durationMs = Math.max(0, at - (state.runStartedAt ?? at));
  const next = doc.results.findLastIndex((row) => row.run < run.n) + 1;
  doc.results.splice(next, 0, {
    run: run.n,
    conversationId,
    workerTitle: run.title,
    at,
    outcome,
    editedPaths: [...editedPaths],
    ...((delivered || state.runStartedAt !== undefined) &&
      state.specVersionRead !== undefined && { specVersion: state.specVersionRead }),
    ...(entryRef && { entryRef, preview }),
    ...(run.failure && { failure: { ...run.failure } }),
  });
  run.updatedAt = at;
  run.status = outcome;
  delete state.pendingPrompt;
  delete state.pendingSpecChange;
  delete state.queueSeq;
  delete state.queuedNoticed;
  delete state.runStartedAt;
  delete state.question;
  delete state.editedPaths;
  delete state.outcome;
  delete state.stopBy;
  return {
    type: "run.ended",
    worker: run,
    data: {
      outcome,
      durationMs,
      editedCount: editedPaths.length,
      ...(outcome === "stopped" && by !== undefined && { by }),
      ...(entryRef && { preview, reportRef: { ...entryRef } }),
      ...run.failure,
    },
  };
}

export async function listTicketAcceptances(
  reader: DocumentReader,
  ticketId: string,
  { before = Infinity, limit = 20 }: TicketAcceptancesQuery,
  context: Context,
): Promise<TicketAcceptancesResponse> {
  const board = await reader.snapshot(TicketsDoc, context);
  if (!board?.tickets.some((ticket) => ticket.id === ticketId))
    throw new ProjectError("ticket_not_found", `Unknown Ticket ${ticketId}.`);
  const rows = (await reader.snapshot(TicketResultsDoc, ticketId, context))?.acceptances ?? [];
  const end = rows.findLastIndex((record) => record.revision < before) + 1;
  const start = Math.max(0, end - Math.min(100, Math.max(1, limit)));
  return {
    acceptances: rows
      .slice(start, end)
      .reverse()
      .map((row) => ({ ...row, runs: [...row.runs] })),
    more: start > 0,
  };
}

export async function listTicketResults(
  reader: DocumentReader,
  ticketId: string,
  query: TicketResultsQuery,
  context: Context,
): Promise<TicketResultsResponse> {
  const board = await reader.snapshot(TicketsDoc, context);
  if (!board?.tickets.some((ticket) => ticket.id === ticketId))
    throw new ProjectError("ticket_not_found", `Unknown Ticket ${ticketId}.`);
  const doc = await reader.snapshot(TicketResultsDoc, ticketId, context);
  return resultPage(doc?.results ?? [], query);
}

function visibleReport(row: StoredResult, viewer?: StoredWorker): boolean {
  return (
    row.entryRef?.conversationId === row.conversationId &&
    (viewer?.history !== "own" || row.conversationId === viewer.conversationId)
  );
}

export async function reportTranscriptInTx(
  tx: Tx,
  ticket: StoredTicket,
  viewer: StoredWorker,
  run: number,
) {
  const { results } = await tx.doc(TicketResultsDoc, ticket.id, null);
  const row = results.find((result) => result.run === run);
  if (!row?.entryRef || !visibleReport(row, viewer)) return;
  if (!ticket.workers.some((w) => w.n === run && w.conversationId === row.conversationId)) return;
  const last = row.entryRef.entryId;
  const report = await tx.entry(AssistantEntry, last as EntryId);
  if (report?.conversationId !== row.conversationId) return;
  return { conversationId: report.conversationId, first: 1, last };
}

function summarizeResult(row: StoredResult, reportsOnly = false): TicketResultSummary {
  const { editedPaths, preview, ...summary } = row;
  return {
    ...summary,
    editedCount: editedPaths.length,
    ...(row.entryRef && { entryRef: { ...row.entryRef }, reportId: formatReportId(row.run) }),
    ...(row.failure && { failure: { ...row.failure } }),
    ...(!reportsOnly && preview !== undefined && { preview }),
  };
}

function resultPage(
  rows: readonly StoredResult[],
  { before = Infinity, limit = TICKET_RESULT_PAGE_SIZE, reportsOnly }: TicketResultsQuery,
  viewer?: StoredWorker,
): TicketResultsResponse {
  const size = Math.max(1, Math.min(limit, 100));
  const results = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row || row.run >= before || (reportsOnly && !visibleReport(row, viewer))) continue;
    if (results.length === size) return { results, more: true };
    results.push(summarizeResult(row, reportsOnly));
  }
  return { results, more: false };
}

export async function reportIndexInTx(
  tx: Tx,
  ticketId: string,
  viewer?: StoredWorker,
  before?: number,
): Promise<TicketResultsResponse> {
  const doc = await tx.doc(TicketResultsDoc, ticketId, null);
  return resultPage(
    doc.results,
    { reportsOnly: true, ...(before !== undefined && { before }) },
    viewer,
  );
}

export async function describeReportInTx(
  tx: Tx,
  ticket: StoredTicket,
  run: number,
  {
    description,
    expectedRevision,
    accepted,
  }: {
    description: string;
    expectedRevision?: number;
    accepted?: boolean;
  },
): Promise<void> {
  const { results } = await tx.doc(TicketResultsDoc, ticket.id, null);
  const row = results.find((result) => result.run === run);
  if (!row || !visibleReport(row))
    throw new ProjectError("invalid_message", "No report available for that run.");
  const text = description.trim();
  if (!validateWithSchema(ReportDescriptionSchema, description).ok)
    throw new ProjectError(
      "invalid_message",
      `Write a single line of up to ${REPORT_DESCRIPTION_CHARS} characters.`,
    );
  if (row.description === text && (accepted === undefined || row.accepted === accepted)) return;
  assertExpectedRevision(`Ticket ${ticket.id}`, ticket, expectedRevision);
  row.description = text;
  if (accepted !== undefined) row.accepted = accepted;
  bumpRevision(ticket);
  await appendEvents(tx, [
    {
      type: "report.described",
      ticketId: ticket.id,
      run,
      conversationId: row.conversationId,
      rev: ticket.revision,
      at: ticket.updatedAt,
      data: { description: text, ...(accepted !== undefined && { accepted }) },
    },
  ]);
}

export async function ticketResultInTx(
  tx: Tx,
  ticketId: string,
  run: number,
  viewer?: StoredWorker,
): Promise<TicketResult | undefined> {
  const doc = await tx.doc(TicketResultsDoc, ticketId, null);
  const row = doc.results.find((item) => item.run === run);
  if (!row || (viewer && !visibleReport(row, viewer))) return;
  const result: TicketResult = {
    ...summarizeResult(row),
    editedPaths: [...row.editedPaths],
  };
  const ref = result.entryRef;
  if (ref && ref.conversationId === result.conversationId) {
    const entry = await tx.entry(ref.entryId as EntryId);
    const reply = entry?.model?.find((message) => message.role === "assistant");
    if (entry?.conversationId === ref.conversationId && reply)
      result.text = contentText(reply.content).trim();
  }
  return result;
}

export async function readTicketEvidence(
  host: Pick<Harness, "commit">,
  ticketId: string,
  run: number,
  context: Context,
): Promise<{ result: TicketResult; currentSpecVersion: number }> {
  return host.commit(async (tx) => {
    const { tickets } = await tx.doc(TicketsDoc);
    const ticket = tickets.find((t) => t.id === ticketId);
    const result = ticket && (await ticketResultInTx(tx, ticketId, run));
    if (!ticket || !result)
      throw new ProjectError("ticket_not_found", `Unknown run ${run} for Ticket ${ticketId}.`);
    return { result, currentSpecVersion: ticket.specVersion };
  }, context);
}

export async function readTicketResult(
  host: Pick<Harness, "commit">,
  ticketId: string,
  run: number,
  context: Context,
): Promise<TicketResult> {
  return (await readTicketEvidence(host, ticketId, run, context)).result;
}
