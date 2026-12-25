import { LiveDoc, type Tx } from "@earendil-works/pi-durable";
import { isClosedTicket, type TicketId } from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, WorkerRunDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { type TicketNoticeScope, withdrawTicketNoticesInTx } from "./notice.ts";
import { invalidateTicketQuestionsInTx } from "./question-ops.ts";
import { setTicketClosed } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";

export async function openTicketInTx(tx: Tx, ticket: StoredTicket): Promise<boolean> {
  if (!isClosedTicket(ticket)) return false;
  await setTicketClosed(tx, ticket, false);
  delete ticket.closedAt;
  return true;
}

export async function closeTicketInTx(tx: Tx, ticket: StoredTicket, at: number): Promise<boolean> {
  const open = ticket.workers.filter((worker) => worker.closedAt === undefined);
  if (open.length)
    throw new ProjectError(
      "ticket_busy",
      `Cannot close Ticket ${ticket.id} while Workers remain open: ${open.map((worker) => worker.id).join(", ")}. Close them with worker close first.`,
    );
  if (isClosedTicket(ticket)) return false;
  await setTicketClosed(tx, ticket, true);
  ticket.closedAt = at;
  return true;
}

export async function closeWorkerInTx(
  tx: Tx,
  worker: StoredWorker,
  at: number,
  options?: { readonly stopTasks?: boolean },
): Promise<boolean> {
  if (worker.closedAt !== undefined) return false;
  worker.closedAt = at;
  const conversationId = workerConversationId(worker.id);
  const state = await tx.doc(WorkerRunDoc, conversationId);
  const { run } = await tx.doc(LiveDoc, conversationId);
  if (options?.stopTasks || run !== undefined || state.runStartedAt !== undefined)
    state.stopping = true;
  delete state.queue;
  delete state.question;
  delete state.resumeTaskId;
  delete state.runStartedAt;
  return true;
}

export async function withdrawTicketMessagesInTx(
  tx: Tx,
  ticketId: TicketId,
  now: number,
  scope: TicketNoticeScope,
): Promise<void> {
  await invalidateTicketQuestionsInTx(tx, ticketId, now, scope);
  await withdrawTicketNoticesInTx(tx, ticketId, scope);
}
