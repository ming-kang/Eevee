import type { Tx } from "@earendil-works/pi-durable";
import { isClosedTicket, type TicketTextEditRequest } from "@eevee/protocol";
import { type StoredTicket, WorkerRunDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { EventDraft } from "./events.ts";
import { workerConversationId } from "./ticket-workers.ts";

function countOccurrences(content: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = content.indexOf(needle, from);
    if (at < 0) return count;
    count++;
    from = at + needle.length;
  }
}

export async function editTicketInTx(
  tx: Tx,
  ticket: StoredTicket,
  input: TicketTextEditRequest,
): Promise<EventDraft[]> {
  if (isClosedTicket(ticket))
    throw new ProjectError(
      "invalid_request",
      `Ticket ${ticket.id} is closed. Reopen it with ticket open before editing.`,
    );
  if (typeof input.oldText !== "string" || input.oldText.length === 0)
    throw new ProjectError("invalid_request", "Ticket edit requires a non-empty oldText.");
  if (typeof input.newText !== "string")
    throw new ProjectError("invalid_request", "Ticket edit requires a string newText.");
  const count = countOccurrences(ticket.content, input.oldText);
  if (count !== 1)
    throw new ProjectError(
      "invalid_request",
      count === 0
        ? `oldText was not found in Ticket ${ticket.id}. Re-read the Ticket with ticket read and retry with exact current text.`
        : `oldText occurs ${count} times in Ticket ${ticket.id}; it must match exactly once. Re-read the Ticket with ticket read and retry with more context.`,
    );
  const at = ticket.content.indexOf(input.oldText);
  const content =
    ticket.content.slice(0, at) + input.newText + ticket.content.slice(at + input.oldText.length);
  if (!content.trim())
    throw new ProjectError("invalid_request", "Ticket content must be non-empty Markdown.");
  if (content === ticket.content) return [];
  ticket.content = content;
  await markTicketChangedInTx(tx, ticket);
  return [{ type: "ticket.edited", data: {} }];
}

async function markTicketChangedInTx(tx: Tx, ticket: StoredTicket): Promise<void> {
  for (const worker of ticket.workers) {
    if (worker.closedAt !== undefined) continue;
    const run = await tx.doc(WorkerRunDoc, workerConversationId(worker.id));
    if (run.assignmentEntryId !== undefined) run.pendingTicketChange = true;
  }
}
