import {
  type ConversationViewPayload,
  type ListEntriesResponse,
  type TicketWorker,
  WorkerId,
} from "@eevee/protocol";
import type { TimelineItem } from "./project-events-core.ts";

export type ReplyRecord = {
  kind: "record";
  workerId: WorkerId;
  entryId: number;
};

export function replyRecordView(
  target: ReplyRecord,
  { entries, nextCursor }: ListEntriesResponse,
): ConversationViewPayload | null {
  const conversationId = WorkerId.number(target.workerId);
  if (
    entries[0]?.id !== target.entryId ||
    entries.some((entry) => entry.conversationId !== conversationId)
  )
    return null;
  return {
    conversation: { id: conversationId },
    docs: {},
    entries: (nextCursor ? entries.slice(0, -1) : entries).toReversed(),
    before: nextCursor ? entries.at(-1)?.id : undefined,
  };
}

export function replyRecord({
  id,
  reply,
}: Pick<TicketWorker, "id" | "reply">): ReplyRecord | undefined {
  return reply && { kind: "record", workerId: id, entryId: reply.entryId };
}

export function endedWithoutReply(item: TimelineItem): WorkerId | undefined {
  if (
    item.kind === "event" &&
    item.event.type === "run.ended" &&
    item.event.data.entryId === undefined
  )
    return item.event.workerId;
}

export function earlierSpecVersion(
  recorded: number | undefined,
  current: number | undefined,
): number | undefined {
  return recorded !== undefined && current !== undefined && recorded !== current
    ? recorded
    : undefined;
}
