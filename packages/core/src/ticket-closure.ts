import { InboxDoc, LiveDoc, ROOT_CONVERSATION_ID, type Tx } from "@earendil-works/pi-durable";
import { pendingTasksInTx } from "@eevee/agent";
import { isClosedTicket } from "@eevee/protocol";
import { AgentScheduleDoc, type StoredTicket, type StoredWorker, WorkerRunDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { setTicketClosed } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import type { WorkerCleanupTask } from "./worker-cleanup.ts";

export async function openTicketInTx(tx: Tx, ticket: StoredTicket): Promise<boolean> {
  if (!isClosedTicket(ticket)) return false;
  await setTicketClosed(tx, ticket, false);
  delete ticket.closedAt;
  return true;
}

export async function closeTicketInTx(tx: Tx, ticket: StoredTicket, at: number): Promise<boolean> {
  if (isClosedTicket(ticket)) return false;
  const schedule = await tx.doc(AgentScheduleDoc);
  const blocked: string[] = [];
  for (const worker of ticket.workers) {
    const conversationId = workerConversationId(worker.id);
    const live = await tx.doc(LiveDoc, conversationId);
    const state = await tx.doc(WorkerRunDoc, conversationId);
    const reasons: string[] = [];
    if (live.run !== undefined) reasons.push("running");
    if (state.stopping) reasons.push("cleaning up");
    if ((await pendingTasksInTx(tx, conversationId)).length > 0)
      reasons.push("active background tasks");
    if (worker.closedAt === undefined) {
      if (schedule.items.some((item) => item.conversationId === conversationId))
        reasons.push("queued work");
      if (schedule.deliveryFrom[conversationId] !== undefined) reasons.push("undelivered result");
      if ((await tx.doc(InboxDoc, conversationId)).items.length > 0)
        reasons.push(
          "unread guidance: another worker send makes it continue, worker close discards it",
        );
    }
    if (reasons.length > 0) blocked.push(`${worker.id} (${reasons.join(", ")})`);
  }
  if (blocked.length > 0)
    throw new ProjectError(
      "ticket_busy",
      `Cannot close Ticket ${ticket.id} while Workers are not ready to seal: ${blocked.join("; ")}. Finish their work or use worker close to stop them explicitly.`,
    );
  for (const worker of ticket.workers) worker.closedAt ??= at;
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
