import {
  reportSpecLabel,
  type Ticket,
  type TicketResult,
  type TicketWorker,
} from "@eevee/protocol";
import { singleLine } from "./extensions/tool-result.ts";
import { formatTicketBody } from "./ticket-ops.ts";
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
  const run =
    ticket.workers.length > 1
      ? ` | ${ticket.workers.length} Workers`
      : ticket.run
        ? ` | Worker ${ticket.run.conversationId} · run ${ticket.run.n}`
        : "";
  const unresolved = ticket.workers.filter(
    (w) =>
      w.status === "failed" ||
      w.status === "blocked" ||
      (w.reportSpecVersion !== undefined && w.reportSpecVersion !== ticket.specVersion),
  );
  const attention =
    unresolved.length && ticket.status !== "done" && ticket.status !== "stopped"
      ? ` | check runs ${unresolved.map((w) => w.n).join(", ")}`
      : "";
  return `${ticket.id} | [${ticket.status}] ${singleLine(ticket.title)}${run}${todos}${tasks}${attention} | revision ${ticket.revision}`;
};

export function formatTicketText(ticket: Ticket): string {
  const lines = [
    `${ticket.id} | [${ticket.status}] ${singleLine(ticket.title)} | spec v${ticket.specVersion} | revision ${ticket.revision} | profile=${ticket.profile ?? "default"}`,
  ];
  const body = formatTicketBody(ticket);
  if (body) lines.push("", body);
  for (const worker of ticket.workers) {
    lines.push(
      `Worker ${worker.conversationId} · run ${worker.n} [${worker.status}] ${singleLine(worker.assignment)}${worker.profile ? ` · ${worker.profile}` : ""}${workerReportSpec(worker, ticket.specVersion)}`,
    );
    if (worker.progress) lines.push(`  Worker progress: ${worker.progress}`);
    if (worker.failure) {
      lines.push(`  Failure: ${worker.failure.reason}`);
      if (worker.failure.detail) lines.push(worker.failure.detail);
    }
  }
  if (ticket.activeTasks > 0 || ticket.failedTasks > 0) {
    lines.push("", `Background tasks: ${ticket.activeTasks} running, ${ticket.failedTasks} failed`);
  }
  if (ticket.report && ticket.run) {
    lines.push(
      "",
      `Report from Worker ${ticket.run.conversationId} · run ${ticket.run.n} (${reportSpecLabel(ticket.report.specVersion, ticket.specVersion)}):`,
      ticket.report.text,
    );
    const edited = formatEditedPaths(ticket.report.editedPaths);
    if (edited !== "") lines.push("", edited);
  }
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
    result.text ?? result.failure?.detail ?? result.failure?.reason ?? "No report available.",
    formatEditedPaths(result.editedPaths),
  ]
    .filter(Boolean)
    .join("\n\n");
}
