import type { InputEntry, InputSubmissionDraft, Tx } from "@earendil-works/pi-durable";
import type { RouterMessageData } from "@eevee/protocol";
import {
  RouterMessageEntry,
  type StoredTicket,
  type WorkerWakeCandidate,
  WorkerWakeQueueDoc,
} from "./docs.ts";
import { formatTicketBrief, ticketBriefTitle } from "./ticket-ops.ts";

export const ROUTER_MESSAGE_PREFIX = "[Router]\n";

const routerMessageEntry = (data: RouterMessageData) => ({ kind: RouterMessageEntry.kind, data });

export function steerInputDraft(input: {
  readonly content: string;
  readonly requestId?: string;
  readonly entry?: InputEntry;
}): InputSubmissionDraft {
  return {
    type: "input",
    whenBusy: "steer",
    onAbort: "keep",
    content: input.content,
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    ...(input.entry === undefined ? {} : { entry: input.entry }),
  };
}

export function assignmentInputContent(
  ticket: Pick<StoredTicket, "id" | "content">,
  prompt: string,
) {
  return {
    content: `${ROUTER_MESSAGE_PREFIX}${formatTicketBrief(ticket)}\n\n[Assignment]\n${prompt}`,
    entry: routerMessageEntry({
      text: prompt,
      assignment: { ticketId: ticket.id, title: ticketBriefTitle(ticket) },
    }),
  };
}

export function routerMessageInput(text: string) {
  return {
    content: `${ROUTER_MESSAGE_PREFIX}${text}`,
    entry: routerMessageEntry({ text }),
  };
}

export async function enqueueWorkerWakeInTx(tx: Tx, item: WorkerWakeCandidate): Promise<void> {
  const doc = await tx.doc(WorkerWakeQueueDoc);
  if (!doc.items.some((existing) => existing.requestId === item.requestId)) {
    doc.items.push(item);
  }
}
