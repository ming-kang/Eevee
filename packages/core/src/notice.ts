import type { Context } from "@earendil-works/chord/context";
import type { UserMessage } from "@earendil-works/pi-ai";
import {
  type ConversationHandle,
  type Harness,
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

export async function recordUserTicketFactInTx(
  tx: Tx,
  root: ConversationHandle,
  input: {
    readonly ticketId: TicketId;
    readonly body: string;
  },
): Promise<void> {
  const at = Date.now();
  if ((await tx.doc(LiveDoc, root.id)).run !== undefined) {
    await root.admit(tx, {
      type: "write",
      entry: ticketUpdateWriteEntry(input.ticketId, input.body, at),
    });
    return;
  }
  await tx.appendEntry(root.id, ticketUpdateWriteEntry(input.ticketId, input.body, at));
}
