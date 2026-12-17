import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import {
  formatReportId,
  isClosedTicket,
  parseReportId,
  reportSpecLabel,
  type Ticket,
  type TicketAcceptance,
  type TicketArtifact,
  type TicketResult,
  type TicketWorker,
} from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, WorkerRunDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { singleLine } from "./extensions/tool-result.ts";
import { pendingQuestionsInTx, questionSubject } from "./question-ops.ts";
import { formatReportIndex, formatTicketBody, reportReviewLabel } from "./ticket-ops.ts";
import { reportIndexInTx, TicketResultsDoc, ticketResultInTx } from "./ticket-results.ts";
import { hasActiveRun } from "./ticket-workers.ts";
import { formatEditedPaths } from "./worker-report.ts";

export function workerReportSpec(worker: TicketWorker, specVersion: number): string {
  return worker.reportSpecVersion === undefined
    ? ""
    : ` · ${reportSpecLabel(worker.reportSpecVersion, specVersion)}`;
}

export function ticketLabel(ticket: Ticket): string {
  const open = ticket.todos.filter((todo) => !todo.done).length;
  const active = ticket.workers.filter(hasActiveRun).length;
  return [
    ticket.id,
    `[${ticket.status}] ${singleLine(ticket.title)}`,
    active && `${active} active Workers`,
    ticket.todos.length && `to-dos ${ticket.todos.length - open}/${ticket.todos.length}`,
    ticket.activeTasks && `${ticket.activeTasks} background tasks`,
    ticket.acceptance &&
      `accepted reports ${ticket.acceptance.runs.map(formatReportId).join(", ")}`,
    `revision ${ticket.revision}`,
  ]
    .filter(Boolean)
    .join(" | ");
}

function deliveryLink(ticketId: string, record: TicketAcceptance, artifactId?: string) {
  return `eevee:${ticketId}/${record.revision}${artifactId ? `/${artifactId}` : ""}`;
}

function acceptanceText(ticketId: string, label: string, record: TicketAcceptance) {
  return `${label} by ${record.by} at ${new Date(record.at).toISOString()} · spec v${record.specVersion} · reports ${record.runs.map(formatReportId).join(", ")}${record.conclusion ? `: ${record.conclusion}` : ""} · ${deliveryLink(ticketId, record)}${(record.artifacts ?? []).map((item) => `\n  ${item.title}: ${deliveryLink(ticketId, record, item.id)}`).join("")}`;
}

function artifactText(ticketId: string, record: TicketAcceptance, item: TicketArtifact) {
  const location = item.path && `${item.path}${item.line ? `:${item.line}` : ""}`;
  return [
    `- ${item.title} · ${deliveryLink(ticketId, record, item.id)}`,
    location && `  File: ${location}${item.workspace ? ` in ${item.workspace}` : ""}`,
    item.href && `  Link: ${item.href}`,
    item.reportId && `  Cites ${item.reportId}`,
    item.detail?.replace(/^/gm, "  "),
  ]
    .filter(Boolean)
    .join("\n");
}

function evidenceText(
  row:
    | Pick<
        TicketResult,
        "accepted" | "description" | "workerTitle" | "conversationId" | "outcome" | "specVersion"
      >
    | undefined,
  run: number,
  specVersion: number,
) {
  if (!row) return `${formatReportId(run)} unavailable`;
  const spec =
    row.specVersion === undefined ? "" : ` · ${reportSpecLabel(row.specVersion, specVersion)}`;
  return `${formatReportId(run)} ${reportReviewLabel(row.accepted)} · ${row.description ?? row.workerTitle ?? "Report"} · Worker ${row.conversationId} (${row.outcome})${spec}`;
}

export async function routerDeliveryViewInTx(
  tx: Tx,
  ticket: StoredTicket,
  revision: number,
  artifactId?: string,
): Promise<string> {
  const { results, acceptances } = await tx.doc(TicketResultsDoc, ticket.id, null);
  const record = acceptances.find((item) => item.revision === revision);
  if (!record)
    throw new ProjectError(
      "invalid_message",
      `${ticket.id} has no acceptance at revision ${revision}. Use the revision from an eevee:${ticket.id}/<revision> link.`,
    );
  const items = (record.artifacts ?? []).filter(
    (item) => artifactId === undefined || item.id === artifactId,
  );
  if (artifactId !== undefined && !items.length)
    throw new ProjectError(
      "invalid_message",
      `Delivery ${deliveryLink(ticket.id, record)} has no item ${artifactId}.`,
    );
  const current = ticket.acceptance?.revision === record.revision;
  const lines = [
    `${deliveryLink(ticket.id, record)} · ${current ? "current acceptance" : "superseded, history only"} · ${ticket.id} [${ticket.status}] ${singleLine(ticket.title)}`,
    `Accepted by ${record.by} at ${new Date(record.at).toISOString()} · ${reportSpecLabel(record.specVersion, ticket.specVersion)} · reports ${record.runs.map(formatReportId).join(", ")}`,
  ];
  if (record.conclusion) lines.push(`Conclusion: ${record.conclusion}`);
  if (items.length)
    lines.push("", "Items:", ...items.map((item) => artifactText(ticket.id, record, item)));
  lines.push(
    "",
    "Evidence:",
    ...record.runs.map((run) =>
      evidenceText(
        results.find((row) => row.run === run),
        run,
        ticket.specVersion,
      ),
    ),
  );
  const cited = artifactId === undefined ? undefined : parseReportId(items[0]?.reportId ?? "");
  const original = cited === undefined ? undefined : await ticketResultInTx(tx, ticket.id, cited);
  if (original?.text !== undefined)
    lines.push(
      "",
      "Cited report:",
      formatHistoricalResult(ticket.id, original, ticket.specVersion),
    );
  else lines.push("Read an original with report read.");
  return lines.join("\n");
}

export async function workerTextInTx(
  tx: Tx,
  worker: StoredWorker,
  specVersion: number,
): Promise<string> {
  const state =
    hasActiveRun(worker) || worker.status === "stopped"
      ? await tx.doc(WorkerRunDoc, worker.conversationId as ConversationId)
      : undefined;
  const question = worker.status === "running" ? state?.question : undefined;
  const id = worker.reportSpecVersion === undefined ? "" : ` · ${formatReportId(worker.n)}`;
  return [
    `Worker ${worker.conversationId} [${worker.status}] ${worker.title}${worker.profile ? ` · ${worker.profile}` : ""}${id}${workerReportSpec(worker, specVersion)}`,
    worker.progress && `  Worker progress: ${worker.progress}`,
    question && !question.answered && `  Awaiting reply: ${question.text}`,
    state?.stopBy && `  Stop requested by ${state.stopBy}`,
    worker.activeTasks && `  Background tasks: ${worker.activeTasks} running`,
    worker.failure && `  Failure: ${worker.failure.reason}`,
    worker.failure?.detail,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function routerTicketViewInTx(tx: Tx, ticket: StoredTicket): Promise<string> {
  const { results, acceptances } = await tx.doc(TicketResultsDoc, ticket.id, null);
  const index = await reportIndexInTx(tx, ticket.id);
  const lines = [
    `${ticket.id} | [${ticket.status}] ${singleLine(ticket.title)} | spec v${ticket.specVersion} | revision ${ticket.revision} | profile=${ticket.profile ?? "default"}`,
  ];
  const previous = acceptances.at(ticket.acceptance ? -2 : -1);
  if (ticket.acceptance) lines.push(acceptanceText(ticket.id, "Accepted", ticket.acceptance));
  if (previous)
    lines.push(acceptanceText(ticket.id, "Previous acceptance (history only)", previous));
  const earlier = acceptances.slice(0, ticket.acceptance ? -2 : -1);
  if (earlier.length)
    lines.push(
      `Earlier acceptances: ${earlier.map((record) => deliveryLink(ticket.id, record)).join(", ")} · read one with ticket read revision.`,
    );
  if (ticket.closedThrough && !isClosedTicket(ticket))
    lines.push("Acceptance requires a new delivery since reopening.");
  const body = formatTicketBody(ticket);
  if (body) lines.push("", body);
  const current = ticket.workers.filter(
    (worker) =>
      hasActiveRun(worker) ||
      worker.activeTasks ||
      (worker.n > (ticket.closedThrough ?? 0) &&
        (worker.status === "failed" || worker.status === "blocked")),
  );
  lines.push(
    `Active Workers: ${current.filter(hasActiveRun).length} · Background tasks: ${ticket.activeTasks} running, ${ticket.failedTasks} failed`,
  );
  for (const worker of current) lines.push(await workerTextInTx(tx, worker, ticket.specVersion));
  const { items } = await pendingQuestionsInTx(tx);
  for (const item of items) {
    if (item.ticketId !== ticket.id || item.status !== "pending") continue;
    lines.push(`Awaiting user: ${item.id} · ${singleLine(questionSubject(item))}`);
  }
  const pending = results.filter(
    (row) => row.run > (ticket.closedThrough ?? 0) && row.entryRef && row.accepted === undefined,
  );
  lines.push(
    `Pending review: ${pending.map((row) => formatReportId(row.run)).join(", ") || "none"}`,
  );
  if (index.results.length) lines.push("", formatReportIndex(index, ticket));
  return lines.join("\n");
}

export function formatHistoricalResult(
  ticketId: string,
  result: TicketResult,
  currentSpecVersion: number,
): string {
  const spec =
    result.specVersion === undefined
      ? ""
      : ` · ${reportSpecLabel(result.specVersion, currentSpecVersion)}`;
  return [
    `${result.reportId} ${reportReviewLabel(result.accepted)} · ${result.description ?? result.workerTitle ?? "Report"}`,
    `${ticketId} · Worker ${result.conversationId} (${result.outcome})${spec}`,
    result.text,
    formatEditedPaths(result.editedPaths),
  ]
    .filter(Boolean)
    .join("\n\n");
}
