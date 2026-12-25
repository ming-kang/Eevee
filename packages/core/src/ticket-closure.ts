import { LiveDoc, type Tx } from "@earendil-works/pi-durable";
import { type Actor, isClosedTicket, type TicketId } from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, WorkerRunDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { EventDraft } from "./events.ts";
import { type TicketNoticeScope, withdrawTicketNoticesInTx } from "./notice.ts";
import { invalidateTicketQuestionsInTx } from "./question-ops.ts";
import { setTicketClosed } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";

export async function openTicketInTx(
  tx: Tx,
  ticket: StoredTicket,
  by: Actor,
): Promise<EventDraft[]> {
  if (!isClosedTicket(ticket)) return [];
  await setTicketClosed(tx, ticket, false);
  delete ticket.closedAt;
  return [{ type: "ticket.opened", data: { by } }];
}

export async function closeTicketInTx(
  tx: Tx,
  ticket: StoredTicket,
  by: Actor,
  at: number,
): Promise<EventDraft[]> {
  const open = ticket.workers.filter((worker) => worker.closedAt === undefined);
  if (open.length)
    throw new ProjectError(
      "ticket_busy",
      `Cannot close Ticket ${ticket.id} while Workers remain open: ${open.map((worker) => worker.id).join(", ")}. Close them with worker close first.`,
    );
  if (isClosedTicket(ticket)) return [];
  await setTicketClosed(tx, ticket, true);
  ticket.closedAt = at;
  return [{ type: "ticket.closed", data: { by } }];
}

export async function closeWorkerInTx(
  tx: Tx,
  worker: StoredWorker,
  by: Actor,
  at: number,
  options?: { readonly stopTasks?: boolean },
): Promise<{ closedNow: boolean; events: EventDraft[] }> {
  if (worker.closedAt !== undefined) return { closedNow: false, events: [] };
  worker.closedAt = at;
  const conversationId = workerConversationId(worker.id);
  const state = await tx.doc(WorkerRunDoc, conversationId);
  const { run } = await tx.doc(LiveDoc, conversationId);
  if (options?.stopTasks || run !== undefined || state.runStartedAt !== undefined)
    state.stopping = true;
  delete state.queue;
  delete state.question;
  delete state.resumeTaskId;
  delete state.pendingTicketChange;
  delete state.runStartedAt;
  return {
    closedNow: true,
    events: [{ type: "worker.closed", worker, data: { by } }],
  };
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
