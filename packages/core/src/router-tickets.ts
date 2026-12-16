import {
  reportSpecLabel,
  type Ticket,
  type TicketAcceptance,
  type TicketResult,
  type TicketResultsResponse,
  type TicketWorker,
} from "@eevee/protocol";
import { singleLine } from "./extensions/tool-result.ts";
import { formatReportIndex, formatTicketBody, reportReviewLabel } from "./ticket-ops.ts";
import { formatEditedPaths } from "./worker-report.ts";

export function workerReportSpec(worker: TicketWorker, specVersion: number): string {
  return worker.reportSpecVersion === undefined
    ? ""
    : ` · ${reportSpecLabel(worker.reportSpecVersion, specVersion)}`;
}

export const ticketLabel = (ticket: Ticket) => {
  const open = ticket.todos.filter((todo) => !todo.done).length;
  const todos =
    ticket.todos.length === 0
      ? ""
      : ` | to-dos ${ticket.todos.length - open}/${ticket.todos.length}`;
  const tasks =
    ticket.activeTasks > 0
      ? ` | ${ticket.activeTasks} task${ticket.activeTasks === 1 ? "" : "s"} running`
      : "";
  const worker = ticket.workers[0];
  const run =
    ticket.workers.length > 1
      ? ` | ${ticket.workers.length} Workers`
      : worker
        ? ` | Worker ${worker.conversationId} · run ${worker.n}`
        : "";
  const unresolved = ticket.workers.filter(
    (w) =>
      w.n > (ticket.closedThrough ?? 0) &&
      (w.status === "failed" ||
        w.status === "blocked" ||
        (w.reportSpecVersion !== undefined && w.reportSpecVersion !== ticket.specVersion)),
  );
  const attention =
    unresolved.length && ticket.status !== "done" && ticket.status !== "stopped"
      ? ` | check runs ${unresolved.map((w) => w.n).join(", ")}`
      : "";
  const accepted = ticket.acceptance ? ` | accepted runs ${ticket.acceptance.runs.join(", ")}` : "";
  return `${ticket.id} | [${ticket.status}] ${singleLine(ticket.title)}${run}${todos}${tasks}${attention}${accepted} | revision ${ticket.revision}`;
};

function acceptanceText(label: string, record: TicketAcceptance) {
  return `${label} by ${record.by} at ${new Date(record.at).toISOString()} · spec v${record.specVersion} · runs ${record.runs.join(", ")}${record.conclusion ? `: ${record.conclusion}` : ""}`;
}

export function formatTicketText(
  ticket: Ticket,
  index: TicketResultsResponse,
  previous?: TicketAcceptance,
): string {
  const lines = [
    `${ticket.id} | [${ticket.status}] ${singleLine(ticket.title)} | spec v${ticket.specVersion} | revision ${ticket.revision} | profile=${ticket.profile ?? "default"}`,
  ];
  if (ticket.acceptance) lines.push(acceptanceText("Accepted", ticket.acceptance));
  else if (ticket.status === "done") lines.push("Closed manually without accepting a delivery.");
  if (previous) lines.push(acceptanceText("Previous acceptance (history only)", previous));
  if (ticket.closedThrough && !ticket.acceptance)
    lines.push(
      `Runs through ${ticket.closedThrough} belong to earlier work, not a new authorization.`,
    );
  const body = formatTicketBody(ticket);
  if (body) lines.push("", body);
  for (const worker of ticket.workers) {
    lines.push(
      `Worker ${worker.conversationId} · run ${worker.n} [${worker.status}] ${worker.title}${worker.profile ? ` · ${worker.profile}` : ""}${workerReportSpec(worker, ticket.specVersion)}`,
    );
    if ((worker.status === "running" || worker.status === "stopping") && worker.progress)
      lines.push(`  Worker progress: ${worker.progress}`);
    if (worker.failure) {
      lines.push(`  Failure: ${worker.failure.reason}`);
      if (worker.failure.detail) lines.push(worker.failure.detail);
    }
  }
  if (ticket.activeTasks > 0 || ticket.failedTasks > 0) {
    lines.push("", `Background tasks: ${ticket.activeTasks} running, ${ticket.failedTasks} failed`);
  }
  if (index.results.length) lines.push("", formatReportIndex(index));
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
    `Historical run ${result.run} (${result.outcome}) · Worker ${result.conversationId} · ${ticketId}${spec}`,
    result.reportId &&
      `${result.reportId} ${reportReviewLabel(result.accepted)} · ${result.description ?? result.workerTitle ?? "Report"}`,
    result.text ?? result.failure?.detail ?? result.failure?.reason ?? "No report available.",
    formatEditedPaths(result.editedPaths),
  ]
    .filter(Boolean)
    .join("\n\n");
}
