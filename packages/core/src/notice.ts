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
  type NoticeData,
  parseNoticeData,
  reportSpecLabel,
  type TicketId,
  type WorkerReplyNoticeData,
} from "@eevee/protocol";
import { NOTICE_ENTRY_KIND } from "./docs.ts";
import { RouterOutboxDoc } from "./router-outbox.ts";

import { formatEditedPaths } from "./worker-report.ts";

type WorkerSource = Pick<WorkerReplyNoticeData, "ticketId" | "workerId">;
export type TicketNoticeScope = "all" | Pick<WorkerSource, "workerId">;

const OUTCOME_LABELS = {
  replied: "Worker reply",
  failed: "Worker failed",
  stopped: "Worker stopped by user",
} as const;

function formatReply(reply: WorkerReplyNoticeData): string {
  const { ticketId, status, blocked, title, workerId, workerTitle, specVersion, body } = reply;
  const spec =
    specVersion === undefined ? "" : reportSpecLabel(specVersion, reply.currentSpecVersion);
  const reference =
    reply.answerEntryId === undefined ? "" : `reply=${workerId}:${reply.answerEntryId}`;
  const meta = [reference, spec].filter(Boolean).join("; ");
  const details = meta ? ` (${meta})` : "";
  const subject = workerTitle ? `${workerTitle} · ${title}` : title;
  const label = blocked ? "Worker blocked" : OUTCOME_LABELS[status];
  const heading = `[${label}: ${workerId} on ${ticketId}] ${subject}`;
  const edited = formatEditedPaths(reply.editedPaths);
  if (status === "stopped") {
    return [
      `${heading} — stopped from the board. Do not restart or replace it unless the user asks.`,
      edited,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  return [`${heading}${details}:`, body, edited].filter(Boolean).join("\n\n");
}

export function workerReplyNotice(replies: WorkerReplyNoticeData[]) {
  return {
    data: { type: "worker_replies" as const, replies },
    content: replies.map(formatReply).join("\n\n---\n\n"),
  };
}

async function editQueuedNotices(
  tx: Tx,
  edit: (reply: WorkerReplyNoticeData) => WorkerReplyNoticeData | undefined,
  withdrawMessage?: (source: WorkerSource) => boolean,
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
      const kept = updated.filter((reply) => reply !== undefined);
      if (kept.length) {
        const { data, content } = workerReplyNotice(kept);
        item.entry.data = data;
        item.content = content;
        continue;
      }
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
  const matches = (source: WorkerSource) =>
    source.ticketId === ticketId && (scope === "all" || source.workerId === scope.workerId);
  const buffered = await tx.doc(RouterOutboxDoc);
  for (let i = buffered.pending.length - 1; i >= 0; i--) {
    const item = buffered.pending[i];
    if (item && matches(item)) buffered.pending.splice(i, 1);
  }
  const withdrawn = await editQueuedNotices(
    tx,
    (reply) => (matches(reply) ? undefined : reply),
    matches,
  );
  for (const submission of withdrawn)
    tx.settleSubmission(submission, { status: "unanswered", reason: "invalidated" });
}

export async function refreshQueuedReplySpecs(
  tx: Tx,
  ticketId: TicketId,
  currentSpecVersion: number,
): Promise<void> {
  await editQueuedNotices(tx, (reply) =>
    reply.ticketId === ticketId &&
    reply.specVersion !== undefined &&
    reply.currentSpecVersion !== currentSpecVersion
      ? { ...reply, currentSpecVersion }
      : reply,
  );
}

function backgroundNotice(data: NoticeData | undefined): boolean {
  switch (data?.type) {
    case "ticket_message":
      return true;
    case "worker_replies":
      return data.replies.every((reply) => reply.status !== "stopped");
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
