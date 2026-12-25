import { InboxDoc, LiveDoc, type LiveState, type Tx } from "@earendil-works/pi-durable";
import {
  formatEeveeRef,
  isClosedTicket,
  type Ticket,
  type TicketWorkerActivity,
  ticketTitle,
} from "@eevee/protocol";
import {
  activeTaskCount,
  type StoredTicket,
  type StoredWorker,
  WorkerRunDoc,
  type WorkerRunState,
  WorkerWakeQueueDoc,
} from "./docs.ts";
import { singleLine } from "./extensions/tool-result.ts";
import { pendingQuestionsInTx, questionSubject } from "./question-ops.ts";
import { workerConversationId } from "./ticket-workers.ts";
import { inboxHasPendingInput, isWaitingOnQuestion, workerActivityFromState } from "./views.ts";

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

export async function workerTextInTx(tx: Tx, worker: StoredWorker): Promise<string> {
  const conversationId = workerConversationId(worker.id);
  const [live, state, queue, inbox] = await Promise.all([
    tx.doc(LiveDoc, conversationId),
    tx.doc(WorkerRunDoc, conversationId),
    tx.doc(WorkerWakeQueueDoc),
    tx.doc(InboxDoc, conversationId),
  ]);
  return workerText(
    worker,
    live,
    state,
    queue.items.some((item) => item.conversationId === conversationId) ||
      inboxHasPendingInput(inbox),
  );
}

export function workerText(
  worker: StoredWorker,
  live: LiveState | undefined,
  state: WorkerRunState | undefined,
  hasPending: boolean,
): string {
  const activity = workerActivityFromState(worker, live, state, hasPending);
  const link = workerReplyLink(worker);
  return [
    `Worker ${worker.id} [${activity}] ${worker.title}${worker.profile ? ` · ${worker.profile}` : ""}`,
    isWaitingOnQuestion(live, state) &&
      state?.question &&
      `  Awaiting reply: ${state.question.text}`,
    worker.activeTasks && `  Background tasks: ${worker.activeTasks} running`,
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
  const queue = await tx.doc(WorkerWakeQueueDoc);
  const states = await Promise.all(
    ticket.workers.map(async (worker) => {
      const conversationId = workerConversationId(worker.id);
      const [live, state, inbox] = await Promise.all([
        tx.doc(LiveDoc, conversationId),
        tx.doc(WorkerRunDoc, conversationId),
        tx.doc(InboxDoc, conversationId),
      ]);
      const hasPending =
        queue.items.some((item) => item.conversationId === conversationId) ||
        inboxHasPendingInput(inbox);
      return {
        worker,
        live,
        state,
        hasPending,
        activity: workerActivityFromState(worker, live, state, hasPending),
      };
    }),
  );
  const open = states.filter(({ worker }) => worker.closedAt === undefined);
  const running = states.filter(({ activity }) => activity === "running").length;
  const lines = [
    `${ticket.id} [${ticketState(ticket)}] ${singleLine(ticketTitle(ticket.content) || "Untitled")} | profile=${ticket.profile ?? "default"}`,
    "",
    ticket.content,
    "",
    `Open Workers: ${open.length} · Running Workers: ${running} · Background tasks: ${activeTaskCount(ticket)} running, ${ticket.failedTasks} failed`,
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
  for (const { worker, live, state, hasPending } of deduped) {
    lines.push(workerText(worker, live, state, hasPending));
  }
  if (deduped.length < states.length)
    lines.push(`${states.length - deduped.length} earlier closed Workers omitted.`);
  lines.push(...(await awaitingUserLinesInTx(tx, ticket.id)));
  return lines.join("\n");
}
