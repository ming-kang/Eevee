import {
  type ConversationHandle,
  type ConversationId,
  type JsonObject,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type SubmissionId,
  type Tx,
} from "@earendil-works/pi-durable";
import { isRecord } from "@eevee/agent";
import { type InboxId, type InboxKind, NOTICE_ENTRY_KIND, type TicketId } from "./docs.ts";
import {
  type NoticeMatchOptions,
  type NoticeWithdrawalReason,
  type QueuedSubmission,
  settleWithdrawnNotices,
  withdrawQueuedNotices,
} from "./submission-queue.ts";

export type HandoffNoticeData = {
  readonly type: "handoff";
  readonly ticketId: TicketId;
  readonly ticketTitle: string;
  readonly epoch: number;
  readonly conversationId: number;
  readonly answerEntryId: number;
};

export type ExecutionFailedNoticeData = {
  readonly type: "execution_failed";
  readonly ticketId: TicketId;
  readonly ticketTitle: string;
  readonly epoch: number;
  readonly taskId: number;
  readonly reason: string;
  readonly detail?: string;
};

export type TicketUpdatedNoticeData = {
  readonly type: "ticket_updated";
  readonly ticketId: TicketId;
  readonly title: string;
  readonly revision: number;
};

export type InboxAnsweredNoticeData = {
  readonly type: "inbox_answered";
  readonly inboxId: InboxId;
  readonly kind: InboxKind;
  readonly ticketId?: TicketId;
  readonly answers?: readonly string[];
  readonly response?: string;
};

export type InboxDismissedNoticeData = {
  readonly type: "inbox_dismissed";
  readonly inboxId: InboxId;
  readonly kind: InboxKind;
  readonly ticketId?: TicketId;
};

export type NoticeData =
  | HandoffNoticeData
  | ExecutionFailedNoticeData
  | TicketUpdatedNoticeData
  | InboxAnsweredNoticeData
  | InboxDismissedNoticeData;

export function isNoticeForTicket(data: unknown, ticketId: TicketId): boolean {
  return isRecord(data) && data.ticketId === ticketId;
}

export function isStaleExecutionNotice(
  data: unknown,
  ticketId: TicketId,
  nextEpoch: number,
): boolean {
  return (
    isRecord(data) &&
    data.ticketId === ticketId &&
    (data.type === "handoff" || data.type === "execution_failed") &&
    typeof data.epoch === "number" &&
    data.epoch < nextEpoch
  );
}

export function isTicketUpdatedNotice(data: unknown, ticketId: TicketId): boolean {
  return isRecord(data) && data.type === "ticket_updated" && data.ticketId === ticketId;
}

export async function invalidateNoticesInTx(
  tx: Tx,
  conversationId: ConversationId,
  predicate: (data: Record<string, unknown>, item: QueuedSubmission) => boolean,
  reason: NoticeWithdrawalReason,
  options?: NoticeMatchOptions,
): Promise<SubmissionId[]> {
  const withdrawn = await withdrawQueuedNotices(tx, conversationId, predicate, options);
  settleWithdrawnNotices(tx, withdrawn, reason);
  return withdrawn;
}

export async function admitNotice(
  tx: Tx,
  conversation: ConversationHandle,
  input: {
    readonly content: string;
    readonly data: NoticeData;
    readonly requestId?: string;
    readonly whenBusy?: "followUp" | "steer";
    readonly onAbort?: "keep" | "withdraw";
  },
): Promise<SubmissionId> {
  return conversation.admit(tx, {
    type: "input",
    content: input.content,
    whenBusy: input.whenBusy ?? "followUp",
    onAbort: input.onAbort ?? "keep",
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    entry: {
      kind: NOTICE_ENTRY_KIND,
      data: input.data as unknown as JsonObject,
    },
  });
}

export async function admitNoticeWrite(
  tx: Tx,
  conversation: ConversationHandle,
  input: {
    readonly content: string;
    readonly data: NoticeData;
    readonly requestId?: string;
    readonly timestamp: number;
  },
): Promise<SubmissionId> {
  return conversation.admit(tx, {
    type: "write",
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    entry: {
      kind: NOTICE_ENTRY_KIND,
      data: input.data as unknown as JsonObject,
      model: [{ role: "user", content: input.content, timestamp: input.timestamp }],
    },
  });
}

export async function notifyTicketUpdatedInTx(
  tx: Tx,
  workerConv: ConversationHandle,
  ticket: { readonly id: TicketId; readonly title: string; readonly revision: number },
  convId: ConversationId,
  now: number,
): Promise<void> {
  const supersededIds = await withdrawQueuedNotices(
    tx,
    convId,
    (data) => isTicketUpdatedNotice(data, ticket.id),
    { includeWrites: true },
  );
  const live = await tx.doc(LiveDoc, convId);
  const content = `Ticket ${ticket.id} ("${ticket.title}", rev ${ticket.revision}) specification was updated. Call ticket({ action: "read" }) to review the latest requirements.`;
  const data: TicketUpdatedNoticeData = {
    type: "ticket_updated",
    ticketId: ticket.id,
    title: ticket.title,
    revision: ticket.revision,
  };
  const requestId = `eevee.ticket.updated:${ticket.id}:${ticket.revision}`;
  if (live.run !== undefined) {
    await admitNotice(tx, workerConv, {
      content,
      data,
      requestId,
      whenBusy: "followUp",
      onAbort: "keep",
    });
  } else {
    await admitNoticeWrite(tx, workerConv, {
      content,
      data,
      requestId,
      timestamp: now,
    });
  }
  settleWithdrawnNotices(tx, supersededIds, "superseded");
}

export async function invalidateTicketNoticesInTx(
  tx: Tx,
  ticketId: TicketId,
  workerConvId?: ConversationId,
): Promise<void> {
  const match = (data: Record<string, unknown>) => isNoticeForTicket(data, ticketId);
  await invalidateNoticesInTx(tx, ROOT_CONVERSATION_ID, match, "invalidated", {
    includeWrites: true,
  });
  if (workerConvId !== undefined) {
    await invalidateNoticesInTx(tx, workerConvId, match, "invalidated", { includeWrites: true });
  }
}
