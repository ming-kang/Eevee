import {
  type ConversationId,
  type InboxItem as QueuedSubmission,
  type SubmissionId,
  InboxDoc as SubmissionQueueDoc,
  type Tx,
} from "@earendil-works/pi-durable";
import { isRecord } from "@eevee/agent";
import { NOTICE_ENTRY_KIND } from "./docs.ts";

export type { QueuedSubmission };

export type NoticeMatchOptions = {
  readonly includeWrites?: boolean;
};

export type NoticeWithdrawalReason = "invalidated" | "superseded";

export function noticeDataOfSubmission(
  item: QueuedSubmission,
  options?: NoticeMatchOptions,
): Record<string, unknown> | undefined {
  if (item.mode === "write") {
    if (!options?.includeWrites) return undefined;
    if (!isRecord(item.entry) || item.entry.kind !== NOTICE_ENTRY_KIND) return undefined;
    return isRecord(item.entry.data) ? item.entry.data : undefined;
  }
  if (item.entry?.kind !== NOTICE_ENTRY_KIND) return undefined;
  return isRecord(item.entry.data) ? item.entry.data : undefined;
}

// Writes only the queue document, so callers may still admit() in the same transaction
// before settling the withdrawn submissions.
export async function withdrawQueuedNotices(
  tx: Tx,
  conversationId: ConversationId,
  predicate: (data: Record<string, unknown>, item: QueuedSubmission) => boolean,
  options?: NoticeMatchOptions,
): Promise<SubmissionId[]> {
  const queue = await tx.doc(SubmissionQueueDoc, conversationId);
  const withdrawn: SubmissionId[] = [];
  for (let i = queue.items.length - 1; i >= 0; i -= 1) {
    const item = queue.items[i];
    if (item === undefined) continue;
    const data = noticeDataOfSubmission(item, options);
    if (data !== undefined && predicate(data, item)) {
      withdrawn.push(item.id);
      queue.items.splice(i, 1);
    }
  }
  withdrawn.reverse();
  return withdrawn;
}

export function settleWithdrawnNotices(
  tx: Tx,
  ids: readonly SubmissionId[],
  reason: NoticeWithdrawalReason,
): void {
  for (const id of ids) {
    tx.settleSubmission(id, { status: "unanswered", reason });
  }
}

export async function hasQueuedInput(tx: Tx, conversationId: ConversationId): Promise<boolean> {
  const queue = await tx.doc(SubmissionQueueDoc, conversationId);
  return queue.items.some((item) => item.mode === "steer" || item.mode === "followUp");
}
