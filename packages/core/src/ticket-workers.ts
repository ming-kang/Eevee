import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type Harness,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { awaitingFeedback, hasActiveRun, isClosedTicket, WorkerId } from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, WorkerBindingDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { hasTicketWork, listStoredTickets } from "./ticket-store.ts";

export function workerConversationId(workerId: WorkerId): ConversationId {
  return WorkerId.number(workerId) as ConversationId;
}

export function latestDispatch(ticket: Readonly<StoredTicket>): StoredWorker | undefined {
  return ticket.workers.at(-1);
}

export function requireWorker(ticket: Readonly<StoredTicket>, workerId: WorkerId): StoredWorker {
  const worker = ticket.workers.find((worker) => worker.id === workerId);
  if (!worker)
    throw new ProjectError(
      "ticket_not_found",
      `Unknown Worker ${workerId} on Ticket ${ticket.id}.`,
    );
  return worker;
}

export async function verifyWorkerBindings(
  harness: Harness,
  context: Context,
): Promise<StoredWorker[]> {
  const tickets = (await listStoredTickets(harness, context)).filter(
    (ticket) => !isClosedTicket(ticket) || hasTicketWork(ticket),
  );
  const active: StoredWorker[] = [];
  const seen = new Set<WorkerId>();
  for (const ticket of tickets) {
    let lastDispatchNo = 0;
    for (const worker of ticket.workers) {
      const { id, dispatchNo } = worker;
      const binding = await harness.snapshot(WorkerBindingDoc, id, context);
      if (
        !WorkerId.is(id) ||
        id === WorkerId.from(ROOT_CONVERSATION_ID) ||
        seen.has(id) ||
        dispatchNo <= lastDispatchNo ||
        binding?.ticketId !== ticket.id
      )
        throw new ProjectError("internal_error", `Invalid Worker ${id} on Ticket ${ticket.id}.`);
      seen.add(id);
      lastDispatchNo = dispatchNo;
      if (hasActiveRun(worker) || awaitingFeedback(worker)) active.push(worker);
    }
  }
  return active;
}
