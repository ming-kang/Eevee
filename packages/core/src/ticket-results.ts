import type { Context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type DocumentReader,
  defineDocFamily,
  type EntryId,
  type Harness,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  clipText,
  isReport,
  plainText,
  REPORT_DESCRIPTION_CHARS,
  REPORT_PREVIEW_CHARS,
  ReportDescriptionSchema,
  type RunFailureSummary,
  TICKET_RESULT_PAGE_SIZE,
  type TicketAcceptance,
  type TicketAcceptancesQuery,
  type TicketAcceptancesResponse,
  type TicketId,
  type TicketResult,
  type TicketResultSummary,
  type TicketResultsQuery,
  type TicketResultsResponse,
  validateWithSchema,
  WorkerId,
} from "@eevee/protocol";
import {
  cloneTicketAcceptance,
  type StoredTicket,
  type StoredWorker,
  type WorkerRunState,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { withdrawTicketNoticesInTx } from "./notice.ts";
import { enqueueSettlementInTx } from "./router-outbox.ts";
import {
  assertTicketRevision,
  readStoredTicket,
  recordTicketRevision,
  requireTicketInTx,
  type TicketRevisionEvent,
} from "./ticket-store.ts";
import { requireWorker, syncTicketActivity, workerConversationId } from "./ticket-workers.ts";
import { readWorkerEdits } from "./worker-edits.ts";

const REPORT_SUMMARY_CHARS = 160;
const SUMMARY_SOURCE_CHARS = 4000;

function replySummary(text: string): string | undefined {
  const line = [...plainText(clipText(text, SUMMARY_SOURCE_CHARS))];
  if (line.length <= REPORT_SUMMARY_CHARS) return line.join("") || undefined;
  return `${line
    .slice(0, REPORT_SUMMARY_CHARS - 1)
    .join("")
    .trimEnd()}…`;
}

type StoredResult = Omit<TicketResult, "text" | "editedCount">;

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
  worker: StoredWorker,
  state: WorkerRunState,
  at: number,
  result: WorkerResult,
): Promise<TicketRevisionEvent> {
  const by = state.stopBy;
  const doc = await tx.doc(TicketResultsDoc, ticket.id, null);
  if (worker.status !== "running" && worker.status !== "stopping")
    throw new ProjectError("ticket_busy", "Worker already settled.");
  const conversationId = workerConversationId(worker.id);
  const { outcome } = result;
  const delivered = "text" in result;
  if (delivered) {
    if (state.specVersionRead === undefined)
      throw new Error("A Worker cannot reply before receiving a Ticket brief.");
    worker.replySpecVersion = state.specVersionRead;
    const summary = replySummary(result.text);
    if (summary) worker.replySummary = summary;
  }
  if (outcome === "failed") worker.failure = { ...result.failure };
  const entryRef = delivered ? { conversationId, entryId: result.entryId } : undefined;
  const preview = delivered ? clipText(result.text, REPORT_PREVIEW_CHARS) : undefined;
  let editedPaths = state.editedPaths ?? [];
  if (!delivered && state.runStartedAt !== undefined) {
    editedPaths = await readWorkerEdits((cursor) =>
      tx.scanEntries({ conversationId, order: "ascending" }, 64, cursor),
    );
  }
  const durationMs = Math.max(0, at - (state.runStartedAt ?? at));
  const next = doc.results.findLastIndex((row) => row.dispatchNo < worker.dispatchNo) + 1;
  doc.results.splice(next, 0, {
    workerId: worker.id,
    dispatchNo: worker.dispatchNo,
    workerTitle: worker.title,
    at,
    outcome,
    editedPaths: [...editedPaths],
    ...((delivered || state.runStartedAt !== undefined) &&
      state.specVersionRead !== undefined && { specVersion: state.specVersionRead }),
    ...(entryRef && { entryRef, preview }),
    ...(worker.failure && { failure: { ...worker.failure } }),
  });
  await enqueueSettlementInTx(tx, ticket, worker, at, outcome, by);
  worker.updatedAt = at;
  worker.status = outcome;
  delete worker.phase;
  state.execution = { kind: "ended" };
  delete state.pendingSpecChange;
  delete state.runStartedAt;
  delete state.resumeTaskId;
  delete state.editedPaths;
  delete state.outcome;
  return {
    type: "run.ended",
    worker,
    data: {
      outcome,
      durationMs,
      editedCount: editedPaths.length,
      ...(outcome === "stopped" && by !== undefined && { by }),
      ...(entryRef && { preview, replyRef: { ...entryRef } }),
      ...worker.failure,
    },
  };
}

export async function listTicketAcceptances(
  reader: DocumentReader,
  ticketId: TicketId,
  { before = Infinity, limit = 20 }: TicketAcceptancesQuery,
  context: Context,
): Promise<TicketAcceptancesResponse> {
  await readStoredTicket(reader, ticketId, context);
  const rows = (await reader.snapshot(TicketResultsDoc, ticketId, context))?.acceptances ?? [];
  const end = rows.findLastIndex((record) => record.revision < before) + 1;
  const start = Math.max(0, end - Math.min(100, Math.max(1, limit)));
  return {
    acceptances: rows.slice(start, end).reverse().map(cloneTicketAcceptance),
    more: start > 0,
  };
}

export async function listTicketResults(
  reader: DocumentReader,
  ticketId: TicketId,
  query: TicketResultsQuery,
  context: Context,
): Promise<TicketResultsResponse> {
  await readStoredTicket(reader, ticketId, context);
  const doc = await reader.snapshot(TicketResultsDoc, ticketId, context);
  return resultPage(doc?.results ?? [], query);
}

function visibleReport(row: StoredResult, viewer?: StoredWorker): boolean {
  return (
    isReport(row) &&
    row.entryRef?.conversationId === WorkerId.number(row.workerId) &&
    (viewer?.history !== "own" || row.workerId === viewer.id)
  );
}

export async function reportTranscriptInTx(
  tx: Tx,
  ticket: StoredTicket,
  viewer: StoredWorker,
  workerId: WorkerId,
) {
  const { results } = await tx.doc(TicketResultsDoc, ticket.id, null);
  const row = results.find((result) => result.workerId === workerId);
  if (!row?.entryRef || !visibleReport(row, viewer)) return;
  if (!ticket.workers.some((worker) => worker.id === workerId)) return;
  const last = row.entryRef.entryId;
  const report = await tx.entry(AssistantEntry, last as EntryId);
  if (report?.conversationId !== row.entryRef.conversationId) return;
  return { conversationId: report.conversationId, first: 1, last };
}

function summarizeResult(row: StoredResult, reportsOnly = false): TicketResultSummary {
  const { editedPaths, preview, ...summary } = row;
  return {
    ...summary,
    editedCount: editedPaths.length,
    ...(row.entryRef && { entryRef: { ...row.entryRef } }),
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
    if (!row || row.dispatchNo >= before || (reportsOnly && !visibleReport(row, viewer))) continue;
    if (results.length === size) return { results, more: true };
    results.push(summarizeResult(row, reportsOnly));
  }
  return { results, more: false };
}

export async function reportIndexInTx(
  tx: Tx,
  ticket: StoredTicket,
  viewer?: StoredWorker,
  before?: WorkerId,
): Promise<TicketResultsResponse> {
  const doc = await tx.doc(TicketResultsDoc, ticket.id, null);
  const beforeDispatch =
    before === undefined ? undefined : requireWorker(ticket, before).dispatchNo;
  return resultPage(
    doc.results,
    { reportsOnly: true, ...(beforeDispatch !== undefined && { before: beforeDispatch }) },
    viewer,
  );
}

export async function takePendingReplyInTx(tx: Tx, ticket: StoredTicket, worker: StoredWorker) {
  const { results } = await tx.doc(TicketResultsDoc, ticket.id, null);
  const index = results.findIndex((row) => row.workerId === worker.id);
  const row = results[index];
  if (!row?.entryRef || row.description !== undefined || row.outcome !== worker.status)
    throw new ProjectError("ticket_busy", `No pending reply from ${worker.id}.`);
  const editedPaths = [...row.editedPaths];
  results.splice(index, 1);
  delete worker.replySpecVersion;
  delete worker.replySummary;
  return editedPaths;
}

export async function saveReportInTx(
  tx: Tx,
  ticket: StoredTicket,
  worker: StoredWorker,
  entryId: number,
  description: string,
): Promise<void> {
  const reply = await ticketResultInTx(tx, ticket.id, worker.id);
  if (!reply?.text || reply.entryRef?.entryId !== entryId)
    throw new ProjectError(
      "invalid_request",
      "Reply unavailable or superseded. Use worker read for the current reply.",
    );
  if (worker.status === "reported" && reply.description === description.trim()) return;
  if (worker.status !== "review" || reply.outcome !== "review")
    throw new ProjectError(
      "invalid_request",
      "Save a complete reply awaiting feedback. Follow up with blocked Workers instead.",
    );
  await withdrawTicketNoticesInTx(tx, ticket.id, { workerId: worker.id });
  await recordDescription(tx, ticket, worker, description, true);
}

export async function describeReportInTx(
  tx: Tx,
  ticket: StoredTicket,
  workerId: WorkerId,
  { description, expectedRevision }: { description: string; expectedRevision?: number },
): Promise<void> {
  const row = await ticketResultInTx(tx, ticket.id, workerId);
  if (!row || !visibleReport(row))
    throw new ProjectError("invalid_request", `No saved report for Worker ${workerId}.`);
  if (row.description === description.trim()) return;
  assertTicketRevision(ticket, expectedRevision);
  await recordDescription(tx, ticket, requireWorker(ticket, workerId), description, false);
}

async function recordDescription(
  tx: Tx,
  ticket: StoredTicket,
  worker: StoredWorker,
  description: string,
  saved: boolean,
) {
  const { results } = await tx.doc(TicketResultsDoc, ticket.id, null);
  const row = results.find((result) => result.workerId === worker.id);
  if (!row || !validateWithSchema(ReportDescriptionSchema, description).ok)
    throw new ProjectError(
      "invalid_request",
      `Write a single line of up to ${REPORT_DESCRIPTION_CHARS} characters.`,
    );
  const text = description.trim();
  row.description = text;
  worker.replySummary = plainText(text) || text;
  const events: TicketRevisionEvent[] = [];
  if (saved) {
    worker.status = "reported";
    worker.updatedAt = Date.now();
    events.push(...(await syncTicketActivity(tx, ticket, worker)));
  }
  events.push({
    type: "report.described",
    worker: { id: worker.id, dispatchNo: worker.dispatchNo },
    data: { description: text, saved },
  });
  await recordTicketRevision(tx, ticket, events);
}

export async function ticketResultInTx(
  tx: Tx,
  ticketId: TicketId,
  workerId: WorkerId,
  viewer?: StoredWorker,
): Promise<TicketResult | undefined> {
  const doc = await tx.doc(TicketResultsDoc, ticketId, null);
  const row = doc.results.find((item) => item.workerId === workerId);
  if (!row || (viewer && !visibleReport(row, viewer))) return;
  const result: TicketResult = {
    ...summarizeResult(row),
    editedPaths: [...row.editedPaths],
  };
  const ref = result.entryRef;
  if (ref && ref.conversationId === WorkerId.number(row.workerId)) {
    const entry = await tx.entry(ref.entryId as EntryId);
    const reply = entry?.model?.find((message) => message.role === "assistant");
    if (entry?.conversationId === ref.conversationId && reply)
      result.text = contentText(reply.content).trim();
  }
  return result;
}

export async function readTicketResult(
  host: Pick<Harness, "commit">,
  ticketId: TicketId,
  workerId: WorkerId,
  context: Context,
): Promise<TicketResult> {
  return host.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    requireWorker(ticket, workerId);
    const result = await ticketResultInTx(tx, ticket.id, workerId);
    if (!result)
      throw new ProjectError(
        "ticket_not_found",
        `Unknown result for Worker ${workerId} on Ticket ${ticket.id}.`,
      );
    return result;
  }, context);
}
