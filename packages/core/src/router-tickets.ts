import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import {
  formatReportId,
  isClosedTicket,
  reportSpecLabel,
  type Ticket,
  type TicketAcceptance,
  type TicketResult,
  type TicketWorker,
} from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, WorkerRunDoc } from "./docs.ts";
import { singleLine } from "./extensions/tool-result.ts";
import { inboxSubject, pendingInboxInTx } from "./inbox-ops.ts";
import { formatReportIndex, formatTicketBody, reportReviewLabel } from "./ticket-ops.ts";
import { reportIndexInTx, TicketResultsDoc } from "./ticket-results.ts";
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

function acceptanceText(label: string, record: TicketAcceptance) {
  return `${label} by ${record.by} at ${new Date(record.at).toISOString()} · spec v${record.specVersion} · reports ${record.runs.map(formatReportId).join(", ")}${record.conclusion ? `: ${record.conclusion}` : ""}`;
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
  if (ticket.acceptance) lines.push(acceptanceText("Accepted", ticket.acceptance));
  else if (ticket.status === "done") lines.push("Closed manually without accepting a delivery.");
  if (previous) lines.push(acceptanceText("Previous acceptance (history only)", previous));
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
  const { items } = await pendingInboxInTx(tx);
  for (const item of items) {
    if (item.ticketId !== ticket.id || item.status !== "pending") continue;
    const report =
      item.payload.kind === "review" && item.payload.reportRun
        ? ` ${formatReportId(item.payload.reportRun)}`
        : "";
    lines.push(`Awaiting user: ${item.kind}${report} · ${singleLine(inboxSubject(item.payload))}`);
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
