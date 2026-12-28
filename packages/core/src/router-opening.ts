import type { Context } from "@earendil-works/chord/context";
import {
  type DocumentReader,
  type Harness,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { runningTasksNote } from "@eevee/agent";
import { ticketTitle } from "@eevee/protocol";
import { readRouterQuestions, TicketIndexDoc } from "./docs.ts";
import { boundary } from "./history/text.ts";
import { questionSubject } from "./question-ops.ts";
import { ticketState, workerReplyLink } from "./router-tickets.ts";
import { readTicketTaskCounts } from "./task-events.ts";
import { readTicketsById } from "./ticket-store.ts";
import { readWorkerActivities } from "./views.ts";

const MAX_SUBJECT_CHARS = 120;
const WORKER_PREVIEW = 8;

const clip = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_SUBJECT_CHARS
    ? `${line.slice(0, boundary(line, MAX_SUBJECT_CHARS - 1))}…`
    : line;
};

export async function routerOpening(
  reader: DocumentReader & Pick<Harness, "commit">,
  context: Context,
): Promise<string | undefined> {
  const [index, pending, tasks] = await Promise.all([
    reader.snapshot(TicketIndexDoc, context),
    readRouterQuestions(reader, context, "pending"),
    runningTasksNote(reader, ROOT_CONVERSATION_ID, context),
  ]);
  const open = await readTicketsById(reader, index?.openIds ?? [], context);
  const lines: string[] = [];
  for (const ticket of open) {
    const activities = await readWorkerActivities(reader, ticket, context);
    const openWorkers = ticket.workers.filter((worker) => worker.closedAt === undefined);
    const { activeTasks } = await readTicketTaskCounts(reader, ticket, context);
    const state: string[] = [ticketState(ticket)];
    if (openWorkers.length)
      state.push(
        openWorkers.some((worker) => activities.get(worker.id) === "running") ? "running" : "idle",
      );
    if (activeTasks) state.push(`tasks=${activeTasks}`);
    lines.push(
      `- ${ticket.id} [${state.join(", ")}]: ${clip(ticketTitle(ticket.content) || "Untitled")}`,
    );
    for (const [index, worker] of openWorkers.entries()) {
      const activity = activities.get(worker.id) ?? "idle";
      if (index >= WORKER_PREVIEW && activity === "idle") continue;
      const status = [activity, workerReplyLink(worker)].filter(Boolean).join(", ");
      lines.push(`  - ${worker.id} [${status}]: ${clip(worker.title)}`);
    }
  }
  for (const item of pending) {
    const status = item.ticketId ? `pending, ${item.ticketId}` : "pending";
    lines.push(`- ${item.id} [${status}]: ${clip(questionSubject(item))}`);
  }
  if (tasks !== undefined) lines.push(tasks);
  return lines.length ? ["<opening>", ...lines, "</opening>"].join("\n") : undefined;
}
