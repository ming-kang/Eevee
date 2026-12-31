import { ROOT_CONVERSATION_ID, type Tx } from "@earendil-works/pi-durable";
import { isClosedTicket, type TicketTextEditRequest, WorkerId } from "@eevee/protocol";
import {
  AgentScheduleDoc,
  RouterDispatchEntry,
  type StoredWorker,
  type TicketRecord,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { expectReply } from "./reply-batches.ts";
import { type FileTargets, saveDispatchTargets } from "./router-files.ts";
import { requireWorkerInTx, touchWorker } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";

type GuidanceItem = NonNullable<TicketTextEditRequest["guidance"]>[number];

export function editTicketInTx(
  ticket: TicketRecord,
  edits: TicketTextEditRequest["edits"],
  at: number,
): boolean {
  if (isClosedTicket(ticket))
    throw new ProjectError("invalid_request", `Ticket ${ticket.id} is closed.`);
  if (!Array.isArray(edits) || edits.length === 0)
    throw new ProjectError("invalid_request", "Ticket edits require a non-empty edits array.");
  const ranges = edits
    .map((edit) => {
      const { oldText, newText } = edit ?? {};
      if (typeof oldText !== "string" || !oldText || typeof newText !== "string")
        throw new ProjectError(
          "invalid_request",
          "Ticket edits require non-empty string oldText and string newText.",
        );
      const start = ticket.content.indexOf(oldText);
      if (start < 0)
        throw new ProjectError(
          "invalid_request",
          `oldText was not found in Ticket ${ticket.id}: ${JSON.stringify(oldText.slice(0, 80))}`,
        );
      let count = 0;
      for (
        let pos = ticket.content.indexOf(oldText);
        pos !== -1;
        pos = ticket.content.indexOf(oldText, pos + 1)
      )
        count++;
      if (count !== 1)
        throw new ProjectError(
          "invalid_request",
          `oldText occurs ${count} times in Ticket ${ticket.id}; it must match exactly once.`,
        );
      return { start, end: start + oldText.length, newText };
    })
    .sort((a, b) => a.start - b.start);
  let cursor = 0;
  const parts: string[] = [];
  for (const { start, end, newText } of ranges) {
    if (start < cursor)
      throw new ProjectError("invalid_request", `Overlapping edits in Ticket ${ticket.id}.`);
    parts.push(ticket.content.slice(cursor, start), newText);
    cursor = end;
  }
  parts.push(ticket.content.slice(cursor));
  const content = parts.join("");
  if (!content.trim())
    throw new ProjectError("invalid_request", "Ticket content must be non-empty Markdown.");
  if (content === ticket.content) return false;
  ticket.content = content;
  ticket.contentUpdatedAt = Math.max(ticket.contentUpdatedAt, at);
  return true;
}

async function resolveGuidanceInTx(
  tx: Tx,
  ticket: TicketRecord,
  guidance: readonly GuidanceItem[],
): Promise<{ worker: StoredWorker; message: string }[]> {
  if (!Array.isArray(guidance) || guidance.length === 0)
    throw new ProjectError("invalid_request", "Guidance must be a non-empty array when provided.");
  const targets = new Set<WorkerId>();
  const resolved: { worker: StoredWorker; message: string }[] = [];
  for (const item of guidance) {
    const workerId = item?.workerId;
    const message = item?.message;
    if (typeof workerId !== "string" || !WorkerId.is(workerId))
      throw new ProjectError(
        "invalid_request",
        `Invalid Worker ID for guidance: ${String(workerId)}.`,
      );
    if (targets.has(workerId))
      throw new ProjectError("invalid_request", `Duplicate guidance for ${workerId}.`);
    targets.add(workerId);
    if (!ticket.workerIds.includes(workerId))
      throw new ProjectError(
        "invalid_request",
        `Worker ${workerId} is not on Ticket ${ticket.id}.`,
      );
    if (typeof message !== "string" || !message.trim())
      throw new ProjectError("invalid_request", `Empty guidance for ${workerId}.`);
    const { worker } = await requireWorkerInTx(tx, workerId, ticket.id);
    if (worker.closedAt !== undefined)
      throw new ProjectError("ticket_busy", `Worker ${workerId} is closed.`);
    resolved.push({ worker, message });
  }
  return resolved;
}

export async function validateTicketGuidanceInTx(
  tx: Tx,
  ticket: TicketRecord,
  guidance: readonly GuidanceItem[],
): Promise<void> {
  await resolveGuidanceInTx(tx, ticket, guidance);
}

export async function queueTicketGuidance(
  tx: Tx,
  ticket: TicketRecord,
  guidance: readonly GuidanceItem[],
  at: number,
  targets?: ReadonlyMap<string, FileTargets>,
): Promise<void> {
  const resolved = await resolveGuidanceInTx(tx, ticket, guidance);
  const schedule = await tx.doc(AgentScheduleDoc);
  const requestFor = (worker: StoredWorker) =>
    `eevee.guidance:${ticket.id}:${ticket.revision}:${worker.id}`;
  for (const { worker, message } of resolved) {
    touchWorker(worker, at);
    const requestId = requestFor(worker);
    await expectReply(tx, ticket.id, worker.id, requestId);
    schedule.items.push({
      kind: "message",
      conversationId: workerConversationId(worker.id),
      requestId,
      content: message,
    });
  }
  for (const { worker, message } of resolved) {
    const dispatch = await tx.appendEntry(RouterDispatchEntry, ROOT_CONVERSATION_ID, {
      data: { ticketId: ticket.id, workerId: worker.id, text: message, at },
    });
    await saveDispatchTargets(tx, requestFor(worker), targets?.get(message), dispatch.id);
  }
}
