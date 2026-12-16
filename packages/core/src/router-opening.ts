import type { Context } from "@earendil-works/chord/context";
import { type DocumentReader, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { runningTasksNote } from "@eevee/agent";
import type { TicketStatus } from "@eevee/protocol";
import { type InboxItem, readInboxItems } from "./docs.ts";
import { workerReportSpec } from "./router-tickets.ts";
import { listStoredTickets } from "./ticket-ops.ts";
import { hasActiveRun } from "./ticket-workers.ts";
import { formatOpenTodos } from "./worker-report.ts";

const OPEN_TICKET_STATUSES: ReadonlySet<TicketStatus> = new Set([
  "running",
  "stopping",
  "review",
  "blocked",
  "failed",
]);
const MAX_SUBJECT_CHARS = 120;
const RECENT_WORKERS = 5;

const clip = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_SUBJECT_CHARS ? `${line.slice(0, MAX_SUBJECT_CHARS - 1)}…` : line;
};

function inboxSubject(item: InboxItem): string {
  const { payload } = item;
  if (payload.kind === "question")
    return payload.items.map((question) => question.question).join(" / ");
  return payload.kind === "review" ? payload.summary : payload.message;
}

export async function routerOpening(reader: DocumentReader, context: Context): Promise<string> {
  const [tickets, pending, tasks] = await Promise.all([
    listStoredTickets(reader, context),
    readInboxItems(reader, context, "pending"),
    runningTasksNote(reader, ROOT_CONVERSATION_ID, context),
  ]);
  const open = tickets.filter((ticket) => OPEN_TICKET_STATUSES.has(ticket.status));
  const lines = ["<opening>"];
  if (open.length === 0) lines.push("Open Tickets: none");
  else {
    lines.push("Open Tickets:");
    for (const ticket of open) {
      lines.push(
        `- ${ticket.id} (${ticket.status}) ${clip(ticket.title)} · spec v${ticket.specVersion}`,
      );
      const openTodos = formatOpenTodos(ticket.todos);
      if (openTodos) lines.push(`  ${openTodos}`);
      if (ticket.activeTasks) lines.push(`  Background tasks running: ${ticket.activeTasks}`);
      let omitted = 0;
      const recent = ticket.workers.length - RECENT_WORKERS;
      for (const [i, worker] of ticket.workers.entries()) {
        if (
          !hasActiveRun(worker) &&
          !worker.activeTasks &&
          (i < recent || worker.n <= (ticket.closedThrough ?? 0))
        ) {
          omitted++;
          continue;
        }
        lines.push(
          `  Worker ${worker.conversationId} (run ${worker.n}, ${worker.status}): ${clip(worker.title)}${workerReportSpec(worker, ticket.specVersion)}`,
        );
        if (hasActiveRun(worker) && worker.progress) lines.push(`    ${clip(worker.progress)}`);
      }
      if (omitted) lines.push(`  ${omitted} earlier Workers omitted; use ticket read for history.`);
    }
  }
  if (pending.length === 0) lines.push("Pending Inbox: none");
  else {
    lines.push("Pending Inbox:");
    for (const item of pending) {
      const about = item.ticketId === undefined ? "" : ` about ${item.ticketId}`;
      const run =
        item.payload.kind === "review" && item.payload.reportRun
          ? ` (run ${item.payload.reportRun})`
          : "";
      lines.push(`- ${item.id} ${item.kind}${about}${run}: ${clip(inboxSubject(item))}`);
    }
  }
  if (tasks !== undefined) lines.push(tasks);
  lines.push("</opening>");
  return lines.join("\n");
}
