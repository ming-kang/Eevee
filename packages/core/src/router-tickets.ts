import type { Tx } from "@earendil-works/pi-durable";
import {
  formatEeveeRef,
  isClosedTicket,
  reportSpecLabel,
  type Ticket,
  type TicketAcceptance,
  type TicketArtifact,
  type TicketId,
  type TicketResult,
  type TicketWorker,
  type WorkerId,
} from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, WorkerRunDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { singleLine } from "./extensions/tool-result.ts";
import { pendingQuestionsInTx, questionSubject } from "./question-ops.ts";
import { formatReportIndex, formatTicketBody, reportReviewLabel } from "./ticket-ops.ts";
import { reportIndexInTx, TicketResultsDoc, ticketResultInTx } from "./ticket-results.ts";
import { hasActiveRun, workerConversationId } from "./ticket-workers.ts";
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
    ticket.acceptance && `accepted reports ${ticket.acceptance.reportWorkers.join(", ")}`,
    `revision ${ticket.revision}`,
  ]
    .filter(Boolean)
    .join(" | ");
}

function deliveryLink(ticketId: TicketId, record: TicketAcceptance, item?: number) {
  return formatEeveeRef({
    kind: "ticket",
    ticketId,
    revision: record.revision,
    ...(item !== undefined && { item }),
  });
}

function reportLink(workerId: WorkerId) {
  return formatEeveeRef({ kind: "worker", workerId, view: "report" });
}

function acceptanceText(ticketId: TicketId, label: string, record: TicketAcceptance) {
  return `${label} by ${record.by} at ${new Date(record.at).toISOString()} · spec v${record.specVersion} · reports ${record.reportWorkers.join(", ")}${record.conclusion ? `: ${record.conclusion}` : ""} · ${deliveryLink(ticketId, record)}${(record.artifacts ?? []).map((item, index) => `\n  ${item.title}: ${deliveryLink(ticketId, record, index + 1)}`).join("")}`;
}

function artifactText(
  ticketId: TicketId,
  record: TicketAcceptance,
  item: TicketArtifact,
  position: number,
) {
  const location = item.path && `${item.path}${item.line ? `:${item.line}` : ""}`;
  return [
    `- ${item.title} · ${deliveryLink(ticketId, record, position)}`,
    location && `  File: ${location}${item.workspace ? ` in ${item.workspace}` : ""}`,
    item.href && `  Link: ${item.href}`,
    item.workerId && `  Cites ${reportLink(item.workerId)}`,
    item.detail?.replace(/^/gm, "  "),
  ]
    .filter(Boolean)
    .join("\n");
}

function evidenceText(
  row:
    | Pick<
        TicketResult,
        "accepted" | "description" | "workerTitle" | "workerId" | "outcome" | "specVersion"
      >
    | undefined,
  workerId: WorkerId,
  specVersion: number,
) {
  if (!row) return `${reportLink(workerId)} unavailable`;
  const spec =
    row.specVersion === undefined ? "" : ` · ${reportSpecLabel(row.specVersion, specVersion)}`;
  return `${reportLink(workerId)} ${reportReviewLabel(row.accepted)} · ${row.description ?? row.workerTitle ?? "Report"} · Worker ${row.workerId} (${row.outcome})${spec}`;
}

export async function routerDeliveryViewInTx(
  tx: Tx,
  ticket: StoredTicket,
  revision: number,
  item?: number,
): Promise<string> {
  const { results, acceptances } = await tx.doc(TicketResultsDoc, ticket.id, null);
  const record = acceptances.find((entry) => entry.revision === revision);
  if (!record)
    throw new ProjectError(
      "invalid_message",
      `${ticket.id} has no acceptance at revision ${revision}. Use the revision from an eevee:${ticket.id}/delivery/<revision> link.`,
    );
  const artifacts = record.artifacts ?? [];
  if (item !== undefined && (!Number.isInteger(item) || item < 1 || item > artifacts.length))
    throw new ProjectError(
      "invalid_message",
      `Delivery ${deliveryLink(ticket.id, record)} has no item ${item}.`,
    );
  const selected =
    item === undefined
      ? artifacts.map((artifact, index) => ({ artifact, position: index + 1 }))
      : [{ artifact: artifacts[item - 1] as TicketArtifact, position: item }];
  const current = ticket.acceptance?.revision === record.revision;
  const lines = [
    `${deliveryLink(ticket.id, record)} · ${current ? "current acceptance" : "superseded, history only"} · ${ticket.id} [${ticket.status}] ${singleLine(ticket.title)}`,
    `Accepted by ${record.by} at ${new Date(record.at).toISOString()} · ${reportSpecLabel(record.specVersion, ticket.specVersion)} · reports ${record.reportWorkers.join(", ")}`,
  ];
  if (record.conclusion) lines.push(`Conclusion: ${record.conclusion}`);
  if (selected.length)
    lines.push(
      "",
      "Items:",
      ...selected.map(({ artifact, position }) =>
        artifactText(ticket.id, record, artifact, position),
      ),
    );
  lines.push(
    "",
    "Evidence:",
    ...record.reportWorkers.map((workerId) =>
      evidenceText(
        results.find((row) => row.workerId === workerId),
        workerId,
        ticket.specVersion,
      ),
    ),
  );
  const cited = item === undefined ? undefined : selected[0]?.artifact.workerId;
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
      ? await tx.doc(WorkerRunDoc, workerConversationId(worker.id))
      : undefined;
  const question = state?.execution.kind === "waiting" ? state.execution : undefined;
  const report = worker.reportSpecVersion === undefined ? "" : ` · ${reportLink(worker.id)}`;
  return [
    `Worker ${worker.id} [${worker.status}] ${worker.title}${worker.profile ? ` · ${worker.profile}` : ""}${report}${workerReportSpec(worker, specVersion)}`,
    worker.progress && `  Worker progress: ${worker.progress}`,
    question && `  Awaiting reply: ${question.text}`,
    state?.stopBy && `  Stop requested by ${state.stopBy}`,
    worker.activeTasks && `  Background tasks: ${worker.activeTasks} running`,
    worker.failure && `  Failure: ${worker.failure.reason}`,
    worker.failure?.detail,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function routerTicketReviewSummaryInTx(
  tx: Tx,
  ticket: StoredTicket,
  workerId: WorkerId,
  action: "approve" | "reject",
): Promise<string> {
  const { results } = await tx.doc(TicketResultsDoc, ticket.id, null);
  const pending = results.filter(
    (row) =>
      row.dispatchNo > (ticket.closedThrough ?? 0) && row.entryRef && row.accepted === undefined,
  );
  const activeWorkers = ticket.workers.filter(hasActiveRun).length;
  if (
    action === "approve" &&
    !isClosedTicket(ticket) &&
    activeWorkers === 0 &&
    ticket.activeTasks === 0 &&
    pending.length === 0
  ) {
    return routerTicketViewInTx(tx, ticket);
  }
  const openTodos = ticket.todos.filter((todo) => !todo.done).length;
  const lines = [
    `${ticket.id} | [${ticket.status}] ${singleLine(ticket.title)} | spec v${ticket.specVersion} | revision ${ticket.revision}`,
    `Active Workers: ${activeWorkers} · Background tasks: ${ticket.activeTasks} running · Open to-dos: ${openTodos}/${ticket.todos.length} · Pending review: ${pending.map((row) => row.workerId).join(", ") || "none"}`,
  ];
  const { items } = await pendingQuestionsInTx(tx);
  for (const item of items) {
    if (item.ticketId !== ticket.id || item.status !== "pending") continue;
    lines.push(`Awaiting user: ${item.id} · ${singleLine(questionSubject(item))}`);
  }
  const reviewed = results.find((row) => row.workerId === workerId);
  if (
    action === "approve" &&
    reviewed?.specVersion !== undefined &&
    reviewed.specVersion !== ticket.specVersion
  ) {
    lines.push(
      `Note: ${workerId} used spec v${reviewed.specVersion} (current v${ticket.specVersion}). Use ticket read to verify current requirements.`,
    );
  }
  return lines.join("\n");
}

export async function routerTicketViewInTx(tx: Tx, ticket: StoredTicket): Promise<string> {
  const { results, acceptances } = await tx.doc(TicketResultsDoc, ticket.id, null);
  const index = await reportIndexInTx(tx, ticket);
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
      (worker.dispatchNo > (ticket.closedThrough ?? 0) &&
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
    (row) =>
      row.dispatchNo > (ticket.closedThrough ?? 0) && row.entryRef && row.accepted === undefined,
  );
  lines.push(`Pending review: ${pending.map((row) => row.workerId).join(", ") || "none"}`);
  if (index.results.length) lines.push("", formatReportIndex(index, ticket));
  return lines.join("\n");
}

export function formatHistoricalResult(
  ticketId: TicketId,
  result: TicketResult,
  currentSpecVersion: number,
): string {
  const spec =
    result.specVersion === undefined
      ? ""
      : ` · ${reportSpecLabel(result.specVersion, currentSpecVersion)}`;
  return [
    `${reportLink(result.workerId)} ${reportReviewLabel(result.accepted)} · ${result.description ?? result.workerTitle ?? "Report"}`,
    `${ticketId} · Worker ${result.workerId} (${result.outcome})${spec}`,
    result.text,
    formatEditedPaths(result.editedPaths),
  ]
    .filter(Boolean)
    .join("\n\n");
}
