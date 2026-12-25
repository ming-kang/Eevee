import type { ConversationId } from "@earendil-works/pi-durable";
import { WorkerId } from "@eevee/protocol";
import type { StoredTicket, StoredWorker } from "./docs.ts";
import { ProjectError } from "./errors.ts";

export function workerConversationId(workerId: WorkerId): ConversationId {
  return WorkerId.number(workerId) as ConversationId;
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
