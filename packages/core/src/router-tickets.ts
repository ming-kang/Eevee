import { type ConversationId, InboxDoc, LiveDoc, type Tx } from "@earendil-works/pi-durable";
import {
  formatEeveeRef,
  isClosedTicket,
  type Ticket,
  type TicketWorkerActivity,
  ticketTitle,
} from "@eevee/protocol";
import { agentRunFactsOf, inboxHasPendingInput, scheduledAgents } from "./agent-state.ts";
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

export function workerState(
  worker: Pick<StoredWorker, "closedAt">,
  activity?: TicketWorkerActivity,
): TicketWorkerActivity {
  if (worker.closedAt !== undefined) return "closed";
  return activity ?? "idle";
}

export function ticketState(ticket: { readonly closedAt?: number }): "open" | "closed" {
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
  const [live, inbox, taskCounts] = await Promise.all([
    tx.doc(LiveDoc, id),
    tx.doc(InboxDoc, id),
    conversationTaskCountsInTx(tx, id),
  ]);
  const run = agentRunFactsOf(live);
  const pending =
    (scheduled ?? scheduledAgents(await tx.doc(AgentScheduleDoc))).has(id) ||
    inboxHasPendingInput(inbox);
  const activity = workerActivity(worker, run, pending);
  return {
    worker,
    activity,
    taskCounts,
    text: formatWorkerText(worker, activity, run.question, taskCounts),
  };
}

function formatWorkerText(
  worker: StoredWorker,
  activity: TicketWorkerActivity,
  question: { text: string } | undefined,
  taskCounts: TaskCounts,
): string {
  const link = workerReplyLink(worker);
  return [
    `Worker ${worker.id} [${activity}] ${worker.title}${worker.profile ? ` · ${worker.profile}` : ""}`,
    question && `  Awaiting reply: ${question.text}`,
    taskCounts.activeTasks && `  Background tasks: ${taskCounts.activeTasks} running`,
    worker.failure &&
      `  Failure: ${worker.failure.reason}${worker.failure.detail ? ` — ${worker.failure.detail}` : ""}`,
    worker.reply &&
      `  Latest reply: ${link}${worker.reply.summary ? ` — ${worker.reply.summary}` : ""}`,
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
    `${ticket.id} [${ticketState(ticket)}] ${singleLine(ticketTitle(ticket.content) || "Untitled")} | profile=${ticket.profile ?? "default"}`,
    "",
    ticket.content,
    "",
    `Open Workers: ${open.length} · Running Workers: ${running} · Background tasks: ${totalTaskCounts.activeTasks} running, ${totalTaskCounts.failedTasks} failed`,
  ];
  const shown = states.filter(
    ({ worker }) =>
      worker.closedAt === undefined || worker.reply !== undefined || worker.failure !== undefined,
  );
  const visible =
    shown.length > 20
      ? [
          ...open.slice(0, 10),
          ...shown.filter(({ worker }) => worker.closedAt !== undefined).slice(-10),
        ]
      : shown;
  const deduped = [...new Map(visible.map((entry) => [entry.worker.id, entry])).values()];
  for (const { text } of deduped) lines.push(text);
  if (deduped.length < states.length)
    lines.push(`${states.length - deduped.length} earlier closed Workers omitted.`);
  lines.push(...(await awaitingUserLinesInTx(tx, ticket.id)));
  return lines.join("\n");
}
