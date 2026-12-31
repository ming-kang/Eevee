import { type ConversationId, LiveDoc, type Tx } from "@earendil-works/pi-durable";
import {
  formatEeveeRef,
  isClosedTicket,
  type Ticket,
  type TicketWorkerActivity,
  ticketTitle,
} from "@eevee/protocol";
import { agentRunFactsOf, scheduledAgents } from "./agent-state.ts";
import { AgentScheduleDoc, type StoredTicket, type StoredWorker } from "./docs.ts";
import { singleLine } from "./extensions/tool-result.ts";
import { pendingQuestionsInTx, questionSubject } from "./question-ops.ts";
import { conversationTaskCountsInTx, type TaskCounts } from "./task-events.ts";
import { workerConversationId } from "./ticket-workers.ts";
import { workerActivity } from "./views.ts";

export function workerReplyLink(worker: Pick<StoredWorker, "id" | "reply">): string | undefined {
  return worker.reply
    ? formatEeveeRef({ kind: "message", workerId: worker.id, entryId: worker.reply.entryId })
    : undefined;
}

function ticketState(ticket: { readonly closedAt?: number }): "open" | "closed" {
  return isClosedTicket(ticket) ? "closed" : "open";
}

export function ticketLabel(
  ticket: Pick<Ticket, "id" | "content" | "closedAt"> & {
    readonly workers: readonly Pick<Ticket["workers"][number], "id" | "closedAt">[];
  },
): string {
  const openWorkers = ticket.workers.filter((worker) => worker.closedAt === undefined);
  return [
    `${ticket.id} [${ticketState(ticket)}] ${singleLine(ticketTitle(ticket.content) || "Untitled")}`,
    openWorkers.length
      ? `open Workers ${openWorkers.map((worker) => worker.id).join(", ")}`
      : "no open Workers",
    ticket.workers.length > openWorkers.length &&
      `${ticket.workers.length - openWorkers.length} closed Workers`,
  ]
    .filter(Boolean)
    .join(" | ");
}

export async function workerSummaryInTx(
  tx: Tx,
  worker: StoredWorker,
  scheduled?: ReadonlySet<ConversationId>,
) {
  const id = workerConversationId(worker.id);
  const [live, taskCounts] = await Promise.all([
    tx.doc(LiveDoc, id),
    conversationTaskCountsInTx(tx, id),
  ]);
  const run = agentRunFactsOf(live);
  const pending = (scheduled ?? scheduledAgents(await tx.doc(AgentScheduleDoc))).has(id);
  const activity = workerActivity(worker, run, pending);
  return {
    worker,
    activity,
    taskCounts,
    text: formatWorkerText(worker, activity, taskCounts),
  };
}

function formatWorkerText(
  worker: StoredWorker,
  activity: TicketWorkerActivity,
  taskCounts: TaskCounts,
): string {
  return [
    `Worker ${worker.id} [${activity}] ${worker.title}${worker.profile ? ` · ${worker.profile}` : ""}`,
    `  Directory: ${worker.cwd}`,
    taskCounts.activeTasks && `  Background tasks: ${taskCounts.activeTasks} running`,
    worker.failure &&
      `  Failure: ${worker.failure.reason}${worker.failure.detail ? ` — ${worker.failure.detail}` : ""}`,
  ]
    .filter(Boolean)
    .join("\n");
}

async function awaitingUserLinesInTx(tx: Tx, ticketId: StoredTicket["id"]): Promise<string[]> {
  const { items } = await pendingQuestionsInTx(tx);
  return items
    .filter((item) => item.ticketId === ticketId && item.status === "pending")
    .map((item) => `Awaiting user: ${item.id} · ${singleLine(questionSubject(item))}`);
}

export async function routerTicketViewInTx(tx: Tx, ticket: StoredTicket): Promise<string> {
  const scheduled = scheduledAgents(await tx.doc(AgentScheduleDoc));
  const states = await Promise.all(
    ticket.workers.map((worker) => workerSummaryInTx(tx, worker, scheduled)),
  );
  const open = states.filter(({ worker }) => worker.closedAt === undefined);
  const running = states.filter(({ activity }) => activity === "running").length;
  const totalTaskCounts = states.reduce(
    (sum, item) => ({
      activeTasks: sum.activeTasks + item.taskCounts.activeTasks,
      failedTasks: sum.failedTasks + item.taskCounts.failedTasks,
    }),
    { activeTasks: 0, failedTasks: 0 },
  );
  const lines = [
    ticket.content,
    "",
    `${ticket.id} [${ticketState(ticket)}] ${singleLine(ticketTitle(ticket.content) || "Untitled")}`,
    `Revision: ${ticket.revision}`,
    `Open Workers: ${open.length} · Running Workers: ${running} · Background tasks: ${totalTaskCounts.activeTasks} running, ${totalTaskCounts.failedTasks} failed`,
  ];
  const visible = open.slice(0, 20);
  const closed = states.filter(({ worker }) => worker.closedAt !== undefined);
  const slots = 20 - visible.length;
  if (slots)
    visible.push(...closed.filter(({ worker }) => worker.reply || worker.failure).slice(-slots));
  for (const { text, worker } of visible) {
    lines.push(text);
    if (worker.reply)
      lines.push(
        `  Latest reply: ${workerReplyLink(worker)}${worker.reply.summary ? ` — ${worker.reply.summary}` : ""}`,
      );
  }
  const others = open.slice(visible.length);
  if (others.length)
    lines.push(
      `Other open Workers (${others.length}): ${others.map(({ worker }) => worker.id).join(", ")}`,
    );
  const omitted = states.length - visible.length - others.length;
  if (omitted) lines.push(`${omitted} closed Worker${omitted === 1 ? "" : "s"} omitted.`);
  lines.push(...(await awaitingUserLinesInTx(tx, ticket.id)));
  return lines.join("\n");
}
