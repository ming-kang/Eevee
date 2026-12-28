import { InboxDoc, LiveDoc, ROOT_CONVERSATION_ID, type Tx } from "@earendil-works/pi-durable";
import { pendingTasksInTx } from "@eevee/agent";
import { isClosedTicket, type TicketBlocker, type TicketBlockerReason } from "@eevee/protocol";
import { AgentScheduleDoc, type StoredWorker, type TicketRecord, WorkerRunDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { cancelReplies } from "./reply-batches.ts";
import { setTicketClosed, touchWorker } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import type { WorkerCleanupTask } from "./worker-cleanup.ts";

export async function openTicketInTx(tx: Tx, ticket: TicketRecord): Promise<boolean> {
  if (!isClosedTicket(ticket)) return false;
  await setTicketClosed(tx, ticket, false);
  delete ticket.closedAt;
  return true;
}

const BLOCKER_REASON_TEXT: Record<TicketBlockerReason, string> = {
  running: "running",
  cleaning_up: "cleaning up",
  background_tasks: "active background tasks",
  queued_work: "queued work",
  undelivered_result: "undelivered result",
  unread_guidance:
    "unread guidance (resuming the Worker delivers it; closing the Worker discards it)",
};

export async function idleTicketWorkers(tx: Tx, ticket: TicketRecord) {
  const schedule = await tx.doc(AgentScheduleDoc);
  const blockers: TicketBlocker[] = [];
  const workers: StoredWorker[] = [];
  for (const id of ticket.workerIds) {
    const conversationId = workerConversationId(id);
    const live = await tx.doc(LiveDoc, conversationId);
    const state = await tx.doc(WorkerRunDoc, conversationId);
    const worker = state.worker;
    if (state.ticketId !== ticket.id || worker?.id !== id)
      throw new ProjectError("ticket_not_found", `Unknown Worker ${id} on Ticket ${ticket.id}.`);
    workers.push(worker);
    const reasons: TicketBlockerReason[] = [];
    const running = live.run !== undefined;
    if (running) reasons.push("running");
    if (state.stopping) reasons.push("cleaning_up");
    if ((await pendingTasksInTx(tx, conversationId)).length > 0) reasons.push("background_tasks");
    if (schedule.items.some((item) => item.conversationId === conversationId))
      reasons.push("queued_work");
    if (
      !running &&
      (schedule.deliveryFrom[conversationId] !== undefined ||
        schedule.batches?.some((batch) => batch.replies.some((reply) => reply.workerId === id)))
    )
      reasons.push("undelivered_result");
    if (worker.closedAt === undefined) {
      if ((await tx.doc(InboxDoc, conversationId)).items.some((item) => item.mode !== "write"))
        reasons.push("unread_guidance");
    }
    if (reasons.length > 0) blockers.push({ workerId: worker.id, title: worker.title, reasons });
  }
  if (blockers.length > 0)
    throw new ProjectError(
      "ticket_busy",
      `Cannot ${isClosedTicket(ticket) ? "delete" : "close"} Ticket ${ticket.id}: ${blockers
        .map(
          (item) =>
            `${item.workerId} (${item.reasons.map((reason) => BLOCKER_REASON_TEXT[reason]).join(", ")})`,
        )
        .join("; ")}.`,
      { blockers },
    );
  return workers;
}

export async function closeTicketInTx(tx: Tx, ticket: TicketRecord, at: number): Promise<boolean> {
  if (isClosedTicket(ticket)) return false;
  for (const worker of await idleTicketWorkers(tx, ticket)) {
    if (worker.closedAt !== undefined) continue;
    worker.closedAt = at;
    touchWorker(worker, at);
  }
  await setTicketClosed(tx, ticket, true);
  ticket.closedAt = at;
  return true;
}

export async function closeWorkerInTx(
  tx: Tx,
  worker: StoredWorker,
  at: number,
  options: { readonly cleanupTask: WorkerCleanupTask },
): Promise<boolean> {
  if (worker.closedAt !== undefined) return false;
  const conversationId = workerConversationId(worker.id);
  const state = await tx.doc(WorkerRunDoc, conversationId);
  const queue = await tx.doc(AgentScheduleDoc);

  worker.closedAt = at;
  state.stopping = true;
  queue.items = queue.items.filter((item) => item.conversationId !== conversationId);
  delete queue.deliveryFrom[conversationId];
  cancelReplies(queue, worker.id);

  await tx.createTask(
    options.cleanupTask,
    { workerConversationId: conversationId },
    {
      ownership: { kind: "conversation" },
      conversationId: ROOT_CONVERSATION_ID,
      background: true,
    },
  );
  return true;
}
