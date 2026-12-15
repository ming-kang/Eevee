import type { Context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  type DocumentReader,
  defineDocFamily,
  type EntryId,
  type Harness,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  clipText,
  REPORT_PREVIEW_CHARS,
  type RunOutcome,
  type TicketAcceptance,
  type TicketAcceptancesResponse,
  type TicketReport,
  type TicketResult,
  type TicketResultsQuery,
  type TicketResultsResponse,
} from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, TicketsDoc, type WorkerRunState } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { TicketEventDraft } from "./events.ts";
import { latestDispatch } from "./ticket-workers.ts";
import { readWorkerEdits } from "./worker-edits.ts";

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

export async function settleTicketRunInTx(
  tx: Tx,
  ticket: StoredTicket,
  run: StoredWorker,
  state: WorkerRunState,
  at: number,
  outcome: RunOutcome,
  report?: TicketReport,
): Promise<TicketEventDraft> {
  const by = state.stopBy;
  const doc = await tx.doc(TicketResultsDoc, ticket.id, null);
  if (run.status !== "running" && run.status !== "stopping")
    throw new ProjectError("ticket_busy", "Worker already settled.");
  const conversationId = run.conversationId as ConversationId;
  let editedPaths = report?.editedPaths ?? state.editedPaths ?? [];
  if (!report && state.runStartedAt !== undefined && state.minEntryId !== undefined) {
    const minEntryId = state.minEntryId as EntryId;
    editedPaths = await readWorkerEdits((cursor) =>
      tx.scanEntries({ conversationId, minEntryId, order: "ascending" }, 64, cursor),
    );
  }
  const preview = report && clipText(report.text, REPORT_PREVIEW_CHARS);
  const durationMs = Math.max(0, at - (state.runStartedAt ?? at));
  const next = doc.results.findLastIndex((row) => row.run < run.n) + 1;
  doc.results.splice(next, 0, {
    run: run.n,
    conversationId,
    at,
    outcome,
    editedPaths: [...editedPaths],
    ...((report || state.runStartedAt !== undefined) &&
      state.specVersionRead !== undefined && { specVersion: state.specVersionRead }),
    ...(report && { entryRef: { ...report.entryRef }, preview }),
    ...(run.failure && { failure: { ...run.failure } }),
  });
  if (report) {
    run.reportSpecVersion = report.specVersion;
    if (latestDispatch(ticket)?.n === run.n) ticket.report = report;
  }
  run.updatedAt = at;
  run.status = outcome;
  delete state.pendingPrompt;
  delete state.pendingSpecChange;
  delete state.queueSeq;
  delete state.queuedNoticed;
  delete state.runStartedAt;
  delete state.minEntryId;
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
      ...(report && { preview, reportRef: { ...report.entryRef } }),
      ...run.failure,
    },
  };
}

export async function listTicketAcceptances(
  reader: DocumentReader,
  ticketId: string,
  { before = Infinity, limit = 20 }: TicketResultsQuery,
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
  reader: Pick<Harness, "snapshot">,
  ticketId: string,
  { before = Infinity, limit = 20 }: TicketResultsQuery,
  context: Context,
): Promise<TicketResultsResponse> {
  const board = await reader.snapshot(TicketsDoc, context);
  if (!board?.tickets.some((ticket) => ticket.id === ticketId))
    throw new ProjectError("ticket_not_found", `Unknown Ticket ${ticketId}.`);
  const doc = await reader.snapshot(TicketResultsDoc, ticketId, context);
  const rows = doc?.results ?? [];
  const size = Math.max(1, Math.min(limit, 100));
  const results = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row || row.run >= before) continue;
    if (results.length === size) return { results, more: true };
    const { editedPaths, ...summary } = row;
    results.push({ ...summary, editedCount: editedPaths.length });
  }
  return { results, more: false };
}

export async function ticketResultInTx(
  tx: Tx,
  ticketId: string,
  run: number,
): Promise<TicketResult | undefined> {
  const doc = await tx.doc(TicketResultsDoc, ticketId, null);
  const row = doc.results.find((item) => item.run === run);
  if (!row) return;
  const result: TicketResult = {
    ...row,
    editedPaths: [...row.editedPaths],
    editedCount: row.editedPaths.length,
    ...(row.failure && { failure: { ...row.failure } }),
    ...(row.entryRef && { entryRef: { ...row.entryRef } }),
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
