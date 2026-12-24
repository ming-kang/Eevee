import type { Tx } from "@earendil-works/pi-durable";
import {
  currentAcceptance,
  failedWorkers,
  formatEeveeRef,
  hasActiveRun,
  isClosedTicket,
  reportSpecLabel,
  type Ticket,
  type TicketAcceptance,
  type TicketArtifact,
  type TicketId,
  type TicketWorker,
  ticketActivity,
  type WorkerId,
  type WorkerResult,
} from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, WorkerRunDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { singleLine } from "./extensions/tool-result.ts";
import { pendingQuestionsInTx, questionSubject } from "./question-ops.ts";
import { formatReportIndex, formatTicketBody } from "./ticket-ops.ts";
import { reportIndex, workerResultInTx } from "./ticket-results.ts";
import { workerConversationId } from "./ticket-workers.ts";
import { formatEditedPaths } from "./worker-report.ts";

export function workerReplySpec({ reply }: TicketWorker, specVersion: number): string {
  return reply ? ` · ${reportSpecLabel(reply.specVersion, specVersion)}` : "";
}

export function workerState({ status, reply }: TicketWorker): string {
  return status === "replied" && reply?.blocked ? "replied, blocked" : status;
}

export function ticketState(ticket: Ticket | StoredTicket): string {
  return [ticket.status, ticketActivity(ticket)].filter(Boolean).join(", ");
}

export function ticketLabel(ticket: Ticket): string {
  const open = ticket.todos.filter((todo) => !todo.done).length;
  const active = ticket.workers.filter(hasActiveRun).length;
  const accepted = currentAcceptance(ticket)?.reportWorkers ?? [];
  return [
    ticket.id,
    `[${ticketState(ticket)}] ${singleLine(ticket.title)}`,
    ticket.blockedReason && `blocked: ${singleLine(ticket.blockedReason)}`,
    active && `${active} active Workers`,
    ticket.todos.length && `to-dos ${ticket.todos.length - open}/${ticket.todos.length}`,
    ticket.activeTasks && `${ticket.activeTasks} background tasks`,
    accepted.length && `accepted reports ${accepted.join(", ")}`,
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
  return `${label} by ${record.by} at ${new Date(record.at).toISOString()} · spec v${record.specVersion}${record.reportWorkers.length ? ` · reports ${record.reportWorkers.join(", ")}` : ""}${record.conclusion ? `: ${record.conclusion}` : ""} · ${deliveryLink(ticketId, record)}${(record.artifacts ?? []).map((item, index) => `\n  ${item.title}: ${deliveryLink(ticketId, record, index + 1)}`).join("")}`;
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

function evidenceText(ticket: StoredTicket, workerId: WorkerId) {
  const worker = ticket.workers.find(({ id }) => id === workerId);
  if (!worker) return `${reportLink(workerId)} unavailable`;
  const { title, reply } = worker;
  return `${reportLink(workerId)} · ${reply?.description ?? title} · Worker ${workerId}${workerReplySpec(worker, ticket.specVersion)}`;
}

export async function routerDeliveryViewInTx(
  tx: Tx,
  ticket: StoredTicket,
  revision: number,
  item?: number,
): Promise<string> {
  const record = ticket.acceptances.find((entry) => entry.revision === revision);
  if (!record)
    throw new ProjectError(
      "invalid_request",
      `${ticket.id} has no delivery ${revision}. Use a delivery link from ticket read.`,
    );
  const artifacts = record.artifacts ?? [];
  if (item !== undefined && (!Number.isInteger(item) || item < 1 || item > artifacts.length))
    throw new ProjectError(
      "invalid_request",
      `Delivery ${deliveryLink(ticket.id, record)} has no item ${item}.`,
    );
  const selected =
    item === undefined
      ? artifacts.map((artifact, index) => ({ artifact, position: index + 1 }))
      : [{ artifact: artifacts[item - 1] as TicketArtifact, position: item }];
  const current = currentAcceptance(ticket)?.revision === record.revision;
  const lines = [
    `${deliveryLink(ticket.id, record)} · ${current ? "current acceptance" : "superseded, history only"} · ${ticket.id} [${ticketState(ticket)}] ${singleLine(ticket.title)}`,
    `Accepted by ${record.by} at ${new Date(record.at).toISOString()} · ${reportSpecLabel(record.specVersion, ticket.specVersion)}${record.reportWorkers.length ? ` · reports ${record.reportWorkers.join(", ")}` : ""}`,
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
  if (record.reportWorkers.length)
    lines.push(
      "",
      "Evidence:",
      ...record.reportWorkers.map((workerId) => evidenceText(ticket, workerId)),
    );
  const citedId = item === undefined ? undefined : selected[0]?.artifact.workerId;
  const cited = ticket.workers.find(({ id }) => id === citedId);
  const original = cited && (await workerResultInTx(tx, cited));
  if (cited && original?.text !== undefined)
    lines.push("", "Cited report:", formatReport(ticket, cited, original));
  else if (record.reportWorkers.length) lines.push("Read an original with report read.");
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
  const report = worker.status === "reported" ? ` · ${reportLink(worker.id)}` : "";
  return [
    `Worker ${worker.id} [${workerState(worker)}] ${worker.title}${worker.profile ? ` · ${worker.profile}` : ""}${report}${workerReplySpec(worker, specVersion)}`,
    worker.progress && `  Worker progress: ${worker.progress}`,
    state?.question && `  Awaiting reply: ${state.question.text}`,
    state?.stopBy && `  Stop requested by ${state.stopBy}`,
    worker.activeTasks && `  Background tasks: ${worker.activeTasks} running`,
    worker.failure && `  Failure: ${worker.failure.reason}`,
    worker.failure?.detail,
  ]
    .filter(Boolean)
    .join("\n");
}

function ticketHeadline(ticket: StoredTicket): string {
  return `${ticket.id} | [${ticketState(ticket)}] ${singleLine(ticket.title)} | spec v${ticket.specVersion}`;
}

function activityLine(ticket: StoredTicket, activeWorkers: number): string {
  return `Active Workers: ${activeWorkers} · Background tasks: ${ticket.activeTasks} running, ${ticket.failedTasks} failed`;
}

function pendingReplies(ticket: StoredTicket) {
  return ticket.workers.filter((w) => w.status === "replied").map((w) => w.id);
}

async function awaitingUserLinesInTx(tx: Tx, ticketId: TicketId): Promise<string[]> {
  const { items } = await pendingQuestionsInTx(tx);
  return items
    .filter((item) => item.ticketId === ticketId && item.status === "pending")
    .map((item) => `Awaiting user: ${item.id} · ${singleLine(questionSubject(item))}`);
}

export async function routerTicketSaveSummaryInTx(
  tx: Tx,
  ticket: StoredTicket,
  workerId: WorkerId,
): Promise<string> {
  const pending = pendingReplies(ticket);
  const activeWorkers = ticket.workers.filter(hasActiveRun).length;
  const settled = activeWorkers === 0 && ticket.activeTasks === 0 && pending.length === 0;
  if (settled && !isClosedTicket(ticket)) {
    return routerTicketViewInTx(tx, ticket);
  }
  const openTodos = ticket.todos.filter((todo) => !todo.done).length;
  const awaiting = pending.length
    ? `${pending.join(", ")} (full replies arrive as notices)`
    : "none";
  const lines = [
    ticketHeadline(ticket),
    `${activityLine(ticket, activeWorkers)} · Open to-dos: ${openTodos}/${ticket.todos.length} · Awaiting feedback: ${awaiting}`,
    ...(await awaitingUserLinesInTx(tx, ticket.id)),
  ];
  const reviewed = ticket.workers.find((row) => row.id === workerId)?.reply;
  if (reviewed && reviewed.specVersion !== ticket.specVersion) {
    lines.push(
      `Note: ${workerId} used spec v${reviewed.specVersion} (current v${ticket.specVersion}). Use ticket read to verify current requirements.`,
    );
  }
  return lines.join("\n");
}

export async function routerTicketViewInTx(tx: Tx, ticket: StoredTicket): Promise<string> {
  const { acceptances } = ticket;
  const accepted = currentAcceptance(ticket);
  const pending = pendingReplies(ticket);
  const index = reportIndex(ticket);
  const lines = [`${ticketHeadline(ticket)} | profile=${ticket.profile ?? "default"}`];
  const previous = acceptances.at(accepted ? -2 : -1);
  if (ticket.blockedReason) lines.push(`Blocked: ${singleLine(ticket.blockedReason)}`);
  if (accepted) lines.push(acceptanceText(ticket.id, "Accepted", accepted));
  if (previous)
    lines.push(acceptanceText(ticket.id, "Previous acceptance (history only)", previous));
  const earlier = acceptances.slice(0, accepted ? -2 : -1);
  if (earlier.length)
    lines.push(
      `Earlier acceptances: ${earlier.map((record) => deliveryLink(ticket.id, record)).join(", ")} · read one with ticket read delivery.`,
    );
  if (ticket.round > 1 && !isClosedTicket(ticket))
    lines.push("After reopening, verify the new delivery against the current requirements.");
  const body = formatTicketBody(ticket);
  if (body) lines.push("", body);
  const failed = new Set(failedWorkers(ticket).map(({ id }) => id));
  const current = ticket.workers.filter(
    (worker) =>
      hasActiveRun(worker) || worker.activeTasks || worker.reply?.blocked || failed.has(worker.id),
  );
  lines.push(activityLine(ticket, current.filter(hasActiveRun).length));
  for (const worker of current) lines.push(await workerTextInTx(tx, worker, ticket.specVersion));
  lines.push(...(await awaitingUserLinesInTx(tx, ticket.id)));
  lines.push(`Awaiting feedback: ${pending.join(", ") || "none"}`);
  if (index.reports.length) lines.push("", formatReportIndex(index, ticket));
  return lines.join("\n");
}

export function formatReport(
  ticket: StoredTicket,
  worker: StoredWorker,
  { text, editedPaths }: WorkerResult,
): string {
  return [
    `${reportLink(worker.id)} · ${worker.reply?.description ?? worker.title}`,
    `${ticket.id} · Worker ${worker.id}${workerReplySpec(worker, ticket.specVersion)}`,
    text,
    formatEditedPaths(editedPaths),
  ]
    .filter(Boolean)
    .join("\n\n");
}
