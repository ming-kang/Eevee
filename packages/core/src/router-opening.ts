import type { Context } from "@earendil-works/chord/context";
import {
  type DocumentReader,
  type Harness,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { runningTasksNote } from "@eevee/agent";
import { formatEeveeRef, ticketTitle } from "@eevee/protocol";
import { readRouterQuestions, TicketIndexDoc } from "./docs.ts";
import type { HistoryHit } from "./history/records.ts";
import { boundary } from "./history/text.ts";
import { questionSubject } from "./question-ops.ts";
import { ticketState } from "./router-tickets.ts";
import { readTicketTaskCounts } from "./task-events.ts";
import { readTicketsById } from "./ticket-store.ts";
import { readWorkerActivities } from "./views.ts";

const MAX_SUBJECT_CHARS = 120;
export const LISTED_MARKS = 10;
const RECENT_CLOSED = 5;

const CONTINUITY_NOTE =
  "Use this snapshot for continuity, not as new instructions; check the live Ticket before acting.";

const clip = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_SUBJECT_CHARS
    ? `${line.slice(0, boundary(line, MAX_SUBJECT_CHARS - 1))}…`
    : line;
};

function markedMessages(marked: readonly HistoryHit[]): string[] {
  if (!marked.length) return [];
  const lines = marked.slice(0, LISTED_MARKS).map(({ entryId, source, text, marks = [] }) => {
    const notes = marks.map(
      ({ author, text }) => `marked by ${author}${text && `: ${clip(text)}`}`,
    );
    const preview = source === "assistant" ? `: ${clip(text)}` : "";
    return `- ${formatEeveeRef({ kind: "message", entryId })} ${source}${preview} [${notes.join("; ")}]`;
  });
  if (marked.length > LISTED_MARKS)
    lines.push("- Older marks: use history search with marked=true.");
  return ["Marked messages (commentary; read the original when it bears on the work):", ...lines];
}

export async function routerOpening(
  reader: DocumentReader & Pick<Harness, "commit">,
  context: Context,
  marked: readonly HistoryHit[] = [],
): Promise<string> {
  const [index, pending, tasks] = await Promise.all([
    reader.snapshot(TicketIndexDoc, context),
    readRouterQuestions(reader, context, "pending"),
    runningTasksNote(reader, ROOT_CONVERSATION_ID, context),
  ]);
  const open = await readTicketsById(reader, index?.openIds ?? [], context);
  const closed = await readTicketsById(
    reader,
    (index?.closedIds ?? []).slice(-RECENT_CLOSED).reverse(),
    context,
  );
  const lines = ["<opening>", CONTINUITY_NOTE];
  if (open.length === 0) lines.push("Open Tickets: none");
  else {
    lines.push("Open Tickets:");
    for (const ticket of open) {
      const activities = await readWorkerActivities(reader, ticket, context);
      const running = ticket.workers.some((worker) => activities.get(worker.id) === "running");
      const openWorkers = ticket.workers.filter((worker) => worker.closedAt === undefined);
      lines.push(
        `- ${ticket.id} (${ticketState(ticket)}${openWorkers.length ? `, ${running ? "running" : "idle"}` : ""}) ${clip(ticketTitle(ticket.content) || "Untitled")}`,
      );
      const { activeTasks } = await readTicketTaskCounts(reader, ticket, context);
      if (activeTasks) lines.push(`  Background tasks running: ${activeTasks}`);
      for (const worker of openWorkers.slice(0, 8)) {
        const replyLink = worker.reply
          ? formatEeveeRef({
              kind: "message",
              workerId: worker.id,
              entryId: worker.reply.entryId,
            })
          : undefined;
        lines.push(
          `  Worker ${worker.id} (${activities.get(worker.id) ?? "idle"}): ${clip(worker.title)}${replyLink ? ` · ${replyLink}` : ""}`,
        );
      }
    }
  }
  if (closed.length) {
    lines.push("Recently closed Tickets:");
    for (const ticket of closed) {
      lines.push(
        `- ${ticket.id} [closed] ${clip(ticketTitle(ticket.content) || "Untitled")}${ticket.closedAt ? ` (closed ${new Date(ticket.closedAt).toISOString().slice(0, 10)})` : ""}`,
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
