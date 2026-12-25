import type { Context } from "@earendil-works/chord/context";
import type { UserMessage } from "@earendil-works/pi-ai";
import {
  type ConversationHandle,
  type Harness,
  InboxDoc,
  type JsonObject,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type SubmissionId,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  formatEeveeRef,
  type NoticeData,
  parseNoticeData,
  type TicketId,
  type WorkerReplyNoticeData,
} from "@eevee/protocol";
import { NOTICE_ENTRY_KIND } from "./docs.ts";
import { isMergeableTicketUpdateBody, RouterOutboxDoc } from "./router-outbox.ts";
import { formatEditedPaths } from "./worker-report.ts";

type WorkerSource = Pick<WorkerReplyNoticeData, "ticketId" | "workerId">;
export type TicketNoticeScope = "all" | Pick<WorkerSource, "workerId">;

function formatReply(reply: WorkerReplyNoticeData): string {
  const { ticketId, status, title, workerId, workerTitle, body, closedBy } = reply;
  const subject = workerTitle ? `${workerTitle} · ${title}` : title;
  const edited = formatEditedPaths(reply.editedPaths);
  if (status === "stopped" || closedBy === "user") {
    return [
      `[Worker closed by user: ${workerId} on ${ticketId}] ${subject} — Do not restart or replace it unless the user asks.`,
      edited,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const label = status === "failed" ? "Worker failed" : "Worker reply";
  const heading = `[${label}: ${workerId} on ${ticketId}] ${subject}`;
  const link =
    reply.answerEntryId === undefined
      ? undefined
      : formatEeveeRef({ kind: "message", workerId, entryId: reply.answerEntryId });
  return [`${heading}:`, body, link ? `Reply link: [${link}](${link})` : "", edited]
    .filter(Boolean)
    .join("\n\n");
}

export function workerReplyNotice(replies: WorkerReplyNoticeData[]) {
  return {
    data: { type: "worker_replies" as const, replies },
    content: replies.map(formatReply).join("\n\n---\n\n"),
  };
}

export function ticketUpdateNotice(ticketId: TicketId, body: string) {
  return {
    data: { type: "ticket_update" as const, ticketId, body },
    content: `[Ticket update: ${ticketId}]\n\n${body}`,
  };
}

function ticketUpdateWriteEntry(ticketId: TicketId, body: string, at: number) {
  const notice = ticketUpdateNotice(ticketId, body);
  return {
    kind: NOTICE_ENTRY_KIND,
    data: notice.data as unknown as JsonObject,
    model: [{ role: "user" as const, content: notice.content, timestamp: at }],
  };
}

async function mergeLastQueuedTicketUpdate(
  tx: Tx,
  conversationId: ConversationHandle["id"],
  ticketId: TicketId,
  body: string,
  at: number,
): Promise<boolean> {
  if (!isMergeableTicketUpdateBody(body)) return false;
  const inbox = await tx.doc(InboxDoc, conversationId);
  const item = inbox.items.at(-1);
  if (item?.mode !== "write" || item.entry.kind !== NOTICE_ENTRY_KIND) return false;
  const notice = parseNoticeData(item.entry.data);
  if (
    notice?.type !== "ticket_update" ||
    notice.ticketId !== ticketId ||
    !isMergeableTicketUpdateBody(notice.body)
  )
    return false;
  item.entry = ticketUpdateWriteEntry(ticketId, body, at) as unknown as JsonObject;
  return true;
}

async function editQueuedNotices(
  tx: Tx,
  edit: (reply: WorkerReplyNoticeData) => WorkerReplyNoticeData | undefined,
  withdrawMessage?: (source: WorkerSource) => boolean,
  withdrawUpdate?: (ticketId: TicketId) => boolean,
): Promise<SubmissionId[]> {
  const queued = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
  const withdrawn: SubmissionId[] = [];
  for (let i = queued.items.length - 1; i >= 0; i--) {
    const item = queued.items[i];
    if (item === undefined || item.mode === "write" || item.entry?.kind !== NOTICE_ENTRY_KIND)
      continue;
    const notice = parseNoticeData(item.entry.data);
    if (notice?.type === "ticket_message") {
      if (!withdrawMessage?.(notice)) continue;
    } else if (notice?.type === "worker_replies") {
      const updated = notice.replies.map(edit);
      if (updated.every((reply, index) => reply === notice.replies[index])) continue;
      const kept = updated.filter((reply): reply is WorkerReplyNoticeData => reply !== undefined);
      if (kept.length) {
        const { data, content } = workerReplyNotice(kept);
        item.entry.data = data;
        item.content = content;
        continue;
      }
    } else if (notice?.type === "ticket_update") {
      if (!withdrawUpdate?.(notice.ticketId)) continue;
    } else continue;
    withdrawn.push(item.id);
    queued.items.splice(i, 1);
  }
  return withdrawn;
}

export async function withdrawTicketNoticesInTx(
  tx: Tx,
  ticketId: TicketId,
  scope: TicketNoticeScope,
): Promise<void> {
  const matchesWorker = (source: WorkerSource) =>
    source.ticketId === ticketId && (scope === "all" || source.workerId === scope.workerId);
  const buffered = await tx.doc(RouterOutboxDoc);
  for (let i = buffered.pending.length - 1; i >= 0; i--) {
    const item = buffered.pending[i];
    if (!item) continue;
    const matches =
      "reply" in item
        ? matchesWorker(item.reply)
        : scope === "all" && item.update.ticketId === ticketId;
    if (matches) buffered.pending.splice(i, 1);
  }
  const withdrawn = await editQueuedNotices(
    tx,
    (reply) => (matchesWorker(reply) ? undefined : reply),
    (source) => matchesWorker(source),
    scope === "all" ? (id) => id === ticketId : undefined,
  );
  for (const submission of withdrawn)
    tx.settleSubmission(submission, { status: "unanswered", reason: "invalidated" });
}

function backgroundNotice(data: NoticeData | undefined): boolean {
  switch (data?.type) {
    case "ticket_message":
      return true;
    case "worker_replies":
      return data.replies.every((reply) => reply.status !== "stopped" && reply.closedBy !== "user");
    default:
      return false;
  }
}

export async function yieldRouterNotice(harness: Harness, context: Context): Promise<void> {
  const target = await harness.commit(async (tx) => {
    const { run, generation, tools } = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
    if (!generation || tools || run?.turns !== 0 || run.inputs.length !== 1) return;
    const id = run.inputs[0];
    if (id === undefined) return;
    const input = await tx.submission(id);
    if (input?.type !== "input" || input.status !== "placed") return;
    const entry = await tx.entry(input.entry);
    if (entry?.kind !== NOTICE_ENTRY_KIND || !backgroundNotice(parseNoticeData(entry.data))) return;
    return run.taskId;
  }, context);
  if (target !== undefined && (await harness.abortTask(target, context)) === "marked") {
    await harness.waitForTask(target, context);
  }
}

export async function admitTicketUpdate(
  tx: Tx,
  conversation: ConversationHandle,
  input: {
    readonly ticketId: TicketId;
    readonly body: string;
    readonly write: boolean;
    readonly requestId: string;
    readonly at: number;
  },
): Promise<boolean> {
  if (input.write) {
    const inbox = await tx.doc(InboxDoc, conversation.id);
    if (inbox.items.some((item) => item.mode !== "write")) return false;
    const merged = await mergeLastQueuedTicketUpdate(
      tx,
      conversation.id,
      input.ticketId,
      input.body,
      input.at,
    );
    if (!merged)
      await conversation.admit(tx, {
        type: "write",
        requestId: input.requestId,
        entry: ticketUpdateWriteEntry(input.ticketId, input.body, input.at),
      });
    return true;
  }
  const notice = ticketUpdateNotice(input.ticketId, input.body);
  await admitNotice(tx, conversation, {
    content: notice.content,
    data: notice.data,
    requestId: input.requestId,
  });
  return true;
}

export async function admitNotice(
  tx: Tx,
  conversation: ConversationHandle,
  input: {
    readonly content: UserMessage["content"];
    readonly data: NoticeData;
    readonly requestId?: string;
    readonly onAbort?: "keep" | "withdraw";
  },
): Promise<SubmissionId> {
  return conversation.admit(tx, {
    type: "input",
    content: input.content,
    whenBusy: backgroundNotice(input.data) ? "followUp" : "steer",
    onAbort: input.onAbort ?? "keep",
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    entry: {
      kind: NOTICE_ENTRY_KIND,
      data: input.data as unknown as JsonObject,
    },
  });
}
