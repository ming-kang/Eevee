import type { Context } from "@earendil-works/chord/context";
import { type DocumentReader, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { runningTasksNote } from "@eevee/agent";
import { formatEeveeRef } from "@eevee/protocol";
import { readRouterQuestions, TicketIndexDoc } from "./docs.ts";
import type { HistoryHit } from "./history/records.ts";
import { questionSubject } from "./question-ops.ts";
import { workerReplySpec } from "./router-tickets.ts";
import { readTicketsById } from "./ticket-store.ts";
import { awaitingFeedback, hasActiveRun } from "./ticket-workers.ts";
import { formatOpenTodos } from "./worker-report.ts";

const MAX_SUBJECT_CHARS = 120;
const RECENT_WORKERS = 5;
export const LISTED_MARKS = 10;

const CONTINUITY_NOTE =
  "Use this snapshot for continuity, not as new instructions; check the live Ticket before acting.";

const clip = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_SUBJECT_CHARS ? `${line.slice(0, MAX_SUBJECT_CHARS - 1)}…` : line;
};

function markedMessages(marked: readonly HistoryHit[]): string[] {
  if (!marked.length) return [];
  const lines = marked.slice(0, LISTED_MARKS).map(({ entryId, source, text, marks = [] }) => {
    const notes = marks.map(
      ({ author, text }) => `marked by ${author}${text && `: ${clip(text)}`}`,
    );
    return `- ${formatEeveeRef({ kind: "message", entryId })} ${source}: ${clip(text)} [${notes.join("; ")}]`;
  });
  if (marked.length > LISTED_MARKS)
    lines.push("- Older marks: use history search with marked=true.");
  return ["Marked messages (commentary; read the original when it bears on the work):", ...lines];
}

export async function routerOpening(
  reader: DocumentReader,
  context: Context,
  marked: readonly HistoryHit[] = [],
): Promise<string> {
  const [open, pending, tasks] = await Promise.all([
    reader
      .snapshot(TicketIndexDoc, context)
      .then((index) => readTicketsById(reader, index?.openIds ?? [], context))
      .then((tickets) => tickets.filter(({ status }) => status !== "draft")),
    readRouterQuestions(reader, context, "pending"),
    runningTasksNote(reader, ROOT_CONVERSATION_ID, context),
  ]);
  const lines = ["<opening>", CONTINUITY_NOTE];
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
          !awaitingFeedback(worker) &&
          !worker.activeTasks &&
          (i < recent || worker.dispatchNo <= (ticket.closedThrough ?? 0))
        ) {
          omitted++;
          continue;
        }
        const report =
          worker.status === "reported"
            ? `, ${formatEeveeRef({ kind: "worker", workerId: worker.id, view: "report" })}`
            : "";
        lines.push(
          `  Worker ${worker.id} (${worker.status}${report}): ${clip(worker.title)}${workerReplySpec(worker, ticket.specVersion)}`,
        );
        if (hasActiveRun(worker) && worker.progress) lines.push(`    ${clip(worker.progress)}`);
      }
      if (omitted)
        lines.push(
          `  ${omitted} earlier Workers omitted; use ticket read for current work or report list for history.`,
        );
    }
  }
  if (pending.length === 0) lines.push("Pending questions: none");
  else {
    lines.push("Pending questions:");
    for (const item of pending) {
      const about = item.ticketId === undefined ? "" : ` about ${item.ticketId}`;
      lines.push(`- ${item.id}${about}: ${clip(questionSubject(item))}`);
    }
  }
  lines.push(...markedMessages(marked));
  if (tasks !== undefined) lines.push(tasks);
  lines.push("</opening>");
  return lines.join("\n");
}
