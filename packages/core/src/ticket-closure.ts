import { InboxDoc, type Tx } from "@earendil-works/pi-durable";
import { isClosedTicket } from "@eevee/protocol";
import { AgentInputQueueDoc, type StoredTicket, type StoredWorker, WorkerRunDoc } from "./docs.ts";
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
  options: { readonly cleanupTask: WorkerCleanupTask },
): Promise<boolean> {
  if (worker.closedAt !== undefined) return false;
  const conversationId = workerConversationId(worker.id);
  const state = await tx.doc(WorkerRunDoc, conversationId);
  const queue = await tx.doc(AgentInputQueueDoc);
  const inbox = await tx.doc(InboxDoc, conversationId);
  const removedSubmissionIds = inbox.items.map((item) => item.id);

  worker.closedAt = at;
  state.stopping = true;
  delete state.question;
  queue.items = queue.items.filter((item) => item.conversationId !== conversationId);
  inbox.items = [];

  for (const id of removedSubmissionIds) {
    tx.settleSubmission(id, { status: "unanswered", reason: "aborted" });
  }
  await tx.createTask(
    options.cleanupTask,
    {},
    {
      ownership: { kind: "conversation" },
      conversationId,
      background: true,
    },
  );
  return true;
}
