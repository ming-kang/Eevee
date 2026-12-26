import type { Context } from "@earendil-works/chord/context";
import type { UserMessage } from "@earendil-works/pi-ai";
import {
  type ConversationHandle,
  type Harness,
  InboxDoc,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type SubmissionId,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  formatEeveeRef,
  type NoticeData,
  type TicketId,
  type WorkerReplyNoticeData,
} from "@eevee/protocol";
import { NoticeEntry } from "./docs.ts";

type WorkerSource = Pick<WorkerReplyNoticeData, "ticketId" | "workerId">;
export type TicketNoticeScope = "all" | Pick<WorkerSource, "workerId">;

const MAX_EDITED_BYTES = 1024;
const EDITED_PREFIX = "Edited (edit/write): ";
const EDITED_PREFIX_BYTES = Buffer.byteLength(EDITED_PREFIX);

export function formatEditedPaths(paths: readonly string[]): string {
  if (paths.length === 0) return "";
  const included: string[] = [];
  let includedBytes = EDITED_PREFIX_BYTES;
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i] as string;
    const singleLine = path.replace(/[\r\n]/g, (value) => JSON.stringify(value).slice(1, -1));
    const singleLineBytes = Buffer.byteLength(singleLine);
    const sepBytes = included.length > 0 ? 2 : 0;
    const count = paths.length - included.length - 1;
    const suffixBytes = count > 0 ? Buffer.byteLength(` (+${count} more)`) : 0;
    if (includedBytes + sepBytes + singleLineBytes + suffixBytes > MAX_EDITED_BYTES) break;
    included.push(singleLine);
    includedBytes += sepBytes + singleLineBytes;
  }
  const remaining = paths.length - included.length;
  const suffix = remaining === 0 ? "" : `${included.length === 0 ? "" : " "}(+${remaining} more)`;
  return EDITED_PREFIX + included.join(", ") + suffix;
}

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
    kind: NoticeEntry.kind,
    data: notice.data,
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
    if (!NoticeEntry.is(entry) || !backgroundNotice(entry.data)) return;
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
  },
): Promise<SubmissionId> {
  return conversation.admit(tx, {
    type: "input",
    content: input.content,
    whenBusy: "steer",
    onAbort: "keep",
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    entry: {
      kind: NoticeEntry.kind,
      data: input.data,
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
  const entry = ticketUpdateWriteEntry(input.ticketId, input.body, Date.now());
  const inbox = await tx.doc(InboxDoc, root.id);
  if (inbox.items.length > 0 && (await tx.doc(LiveDoc, root.id)).run === undefined) {
    await tx.appendEntry(root.id, entry);
    return;
  }
  await root.admit(tx, { type: "write", entry });
}
