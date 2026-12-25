import type { InputEntry, InputSubmissionDraft, Tx } from "@earendil-works/pi-durable";
import { ASSIGNMENT_HEADING, ROUTER_MESSAGE_PREFIX } from "@eevee/protocol";
import {
  RouterMessageEntry,
  type StoredTicket,
  type WorkerWakeCandidate,
  WorkerWakeQueueDoc,
} from "./docs.ts";
import { formatTicketBrief } from "./ticket-ops.ts";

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
  const prefix = `${ROUTER_MESSAGE_PREFIX}${formatTicketBrief(ticket)}\n\n${ASSIGNMENT_HEADING}`;
  return {
    content: `${prefix}${prompt}`,
    entry: {
      kind: RouterMessageEntry.kind,
      data: { from: "router" as const, assignmentStart: prefix.length },
    },
  };
}

export function routerMessageInput(text: string) {
  return {
    content: `${ROUTER_MESSAGE_PREFIX}${text}`,
    entry: { kind: RouterMessageEntry.kind, data: { from: "router" as const } },
  };
}

export async function enqueueWorkerWakeInTx(tx: Tx, item: WorkerWakeCandidate): Promise<void> {
  const doc = await tx.doc(WorkerWakeQueueDoc);
  if (!doc.items.some((existing) => existing.requestId === item.requestId)) {
    doc.items.push(item);
  }
}
