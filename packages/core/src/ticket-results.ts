import type { Context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import type { EntryId, Harness, Tx } from "@earendil-works/pi-durable";
import {
  clipText,
  EVENT_TEXT_CHARS,
  plainText,
  REPORT_DESCRIPTION_CHARS,
  ReportDescriptionSchema,
  type ReportIndex,
  type RunFailureSummary,
  type TicketId,
  type TicketReport,
  validateWithSchema,
  WorkerId,
  type WorkerResult,
} from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, WorkerRunDoc, type WorkerRunState } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { EventDraft } from "./events.ts";
import { withdrawTicketNoticesInTx } from "./notice.ts";
import { enqueueSettlementInTx } from "./router-outbox.ts";
import { recordTicketRevision, requireTicketInTx } from "./ticket-store.ts";
import { requireWorker, workerConversationId } from "./ticket-workers.ts";
import { readWorkerEdits } from "./worker-edits.ts";

const REPLY_SUMMARY_CHARS = 160;
const SUMMARY_SOURCE_CHARS = 4000;
const REPORT_PAGE_SIZE = 20;

function summarizeReply(text: string): string | undefined {
  const line = [...plainText(clipText(text, SUMMARY_SOURCE_CHARS))];
  if (line.length <= REPLY_SUMMARY_CHARS) return line.join("") || undefined;
  return `${line
    .slice(0, REPLY_SUMMARY_CHARS - 1)
    .join("")
    .trimEnd()}…`;
}

export type WorkerEnd =
  | { outcome: "replied"; text: string; entryId: number; blocked?: true }
  | { outcome: "failed"; failure: RunFailureSummary }
  | { outcome: "stopped" };

export async function settleWorkerInTx(
  tx: Tx,
  ticket: StoredTicket,
  worker: StoredWorker,
  state: WorkerRunState,
  at: number,
  end: WorkerEnd,
): Promise<EventDraft> {
  if (end.outcome === "replied") {
    if (state.specVersionRead === undefined)
      throw new Error("A Worker cannot reply before receiving a Ticket brief.");
    const { entryId, blocked } = end;
    const summary = summarizeReply(end.text);
    worker.reply = {
      entryId,
      specVersion: state.specVersionRead,
      ...(summary && { summary }),
      ...(blocked && { blocked }),
    };
  } else if (state.runStartedAt !== undefined) {
    const conversationId = workerConversationId(worker.id);
    state.editedPaths = await readWorkerEdits((cursor) =>
      tx.scanEntries({ conversationId, order: "ascending" }, 64, cursor),
    );
  }
  if (end.outcome === "failed") worker.failure = { ...end.failure };
  worker.status = end.outcome;
  worker.endedAt = at;
  await enqueueSettlementInTx(tx, ticket, worker, at, state.stopBy);
  delete state.queue;
  delete state.question;
  delete state.pendingSpecChange;
  delete state.runStartedAt;
  delete state.resumeTaskId;
  delete state.outcome;
  return {
    type: "run.ended",
    worker,
    data: {
      outcome: end.outcome,
      ...(end.outcome === "replied" && {
        entryId: end.entryId,
        ...(end.blocked && { blocked: end.blocked }),
      }),
      ...(end.outcome === "failed" && { reason: clipText(end.failure.reason, EVENT_TEXT_CHARS) }),
    },
  };
}

export async function workerResultInTx(tx: Tx, worker: StoredWorker): Promise<WorkerResult> {
  const conversationId = workerConversationId(worker.id);
  const { editedPaths = [] } = await tx.doc(WorkerRunDoc, conversationId);
  const entry = worker.reply && (await tx.entry(worker.reply.entryId as EntryId));
  const reply = entry?.model?.find((message) => message.role === "assistant");
  return {
    ...(entry?.conversationId === conversationId &&
      reply && { text: contentText(reply.content).trim() }),
    editedPaths: [...editedPaths],
  };
}

export function readWorkerResult(
  host: Pick<Harness, "commit">,
  ticketId: TicketId,
  workerId: WorkerId,
  context: Context,
): Promise<WorkerResult> {
  return host.commit(
    async (tx) =>
      workerResultInTx(tx, requireWorker(await requireTicketInTx(tx, ticketId), workerId)),
    context,
  );
}

function workerReport(worker: StoredWorker): TicketReport | undefined {
  const { id, title, round, reply } = worker;
  if (worker.status !== "reported" || reply?.description === undefined) return;
  const { description, specVersion } = reply;
  return { workerId: id, title, description, specVersion, round };
}

export function visibleReport(
  ticket: StoredTicket,
  workerId: WorkerId,
  viewer?: StoredWorker,
): { worker: StoredWorker; report: TicketReport } | undefined {
  const worker = ticket.workers.find(({ id }) => id === workerId);
  if (!worker || (viewer?.history === "own" && worker.id !== viewer.id)) return;
  const report = workerReport(worker);
  return report && { worker, report };
}

export function reportIndex(
  ticket: StoredTicket,
  viewer?: StoredWorker,
  before?: WorkerId,
): ReportIndex {
  const end = before === undefined ? Infinity : WorkerId.number(requireWorker(ticket, before).id);
  const found = ticket.workers.flatMap(({ id }) =>
    WorkerId.number(id) < end ? (visibleReport(ticket, id, viewer)?.report ?? []) : [],
  );
  return {
    reports: found.slice(-REPORT_PAGE_SIZE).reverse(),
    more: found.length > REPORT_PAGE_SIZE,
  };
}

export async function saveReportInTx(
  tx: Tx,
  ticket: StoredTicket,
  worker: StoredWorker,
  entryId: number,
  description: string,
): Promise<void> {
  const { reply } = worker;
  if (reply?.entryId !== entryId || !(await workerResultInTx(tx, worker)).text)
    throw new ProjectError(
      "invalid_request",
      "Reply unavailable or superseded. Use worker read for the current reply.",
    );
  if (worker.status === "reported" && reply.description === description.trim()) return;
  if (worker.status !== "replied" || reply.blocked)
    throw new ProjectError(
      "invalid_request",
      "Save a complete reply awaiting feedback. Follow up with blocked Workers instead.",
    );
  await withdrawTicketNoticesInTx(tx, ticket.id, { workerId: worker.id });
  worker.status = "reported";
  await recordDescription(tx, ticket, worker, description, true);
}

export async function describeReportInTx(
  tx: Tx,
  ticket: StoredTicket,
  workerId: WorkerId,
  description: string,
): Promise<void> {
  const found = visibleReport(ticket, workerId);
  if (!found) throw new ProjectError("invalid_request", `No saved report for Worker ${workerId}.`);
  if (found.report.description === description.trim()) return;
  await recordDescription(tx, ticket, found.worker, description, false);
}

async function recordDescription(
  tx: Tx,
  ticket: StoredTicket,
  worker: StoredWorker,
  input: string,
  saved: boolean,
) {
  if (!worker.reply || !validateWithSchema(ReportDescriptionSchema, input).ok)
    throw new ProjectError(
      "invalid_request",
      `Write a single line of up to ${REPORT_DESCRIPTION_CHARS} characters.`,
    );
  const description = input.trim();
  worker.reply.description = description;
  await recordTicketRevision(tx, ticket, [
    { type: "report.described", worker, data: { description, saved } },
  ]);
}
