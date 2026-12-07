import type { UserMessage } from "@earendil-works/pi-ai";
import {
  type ConversationHandle,
  InboxDoc,
  type JsonObject,
  ROOT_CONVERSATION_ID,
  type SubmissionId,
  type Tx,
} from "@earendil-works/pi-durable";
import { type NoticeData, parseNoticeData } from "@eevee/protocol";
import { NOTICE_ENTRY_KIND, WorkerReportsDoc } from "./docs.ts";

const REPORT_SEPARATOR = "\n\n---\n\n";

export function workerReportContent(parts: readonly string[]): UserMessage["content"] {
  return parts.length === 1
    ? (parts[0] ?? "")
    : parts.map((text, index) => ({
        type: "text",
        text: index === parts.length - 1 ? text : text + REPORT_SEPARATOR.slice(0, -1),
      }));
}

export async function invalidateWorkerReportsInTx(
  tx: Tx,
  workerId: string,
): Promise<SubmissionId[]> {
  const buffered = await tx.doc(WorkerReportsDoc);
  for (let i = buffered.pending.length - 1; i >= 0; i--) {
    if (buffered.pending[i]?.workerId === workerId) buffered.pending.splice(i, 1);
  }
  const queued = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
  const withdrawn: SubmissionId[] = [];
  for (let i = queued.items.length - 1; i >= 0; i--) {
    const item = queued.items[i];
    if (item === undefined || item.mode === "write" || item.entry?.kind !== NOTICE_ENTRY_KIND)
      continue;
    const notice = parseNoticeData(item.entry.data);
    if (notice?.type !== "worker_report" && notice?.type !== "worker_reports") continue;
    const reports = notice.type === "worker_report" ? [notice] : notice.reports;
    const kept = reports.filter((report) => report.workerId !== workerId);
    if (kept.length === reports.length) continue;
    if (kept.length === 0) {
      withdrawn.push(item.id);
      queued.items.splice(i, 1);
      continue;
    }
    const parts =
      typeof item.content === "string"
        ? item.content.split(REPORT_SEPARATOR)
        : item.content.map((block, index) =>
            block.type === "text"
              ? index === item.content.length - 1
                ? block.text
                : block.text.slice(0, -REPORT_SEPARATOR.length + 1)
              : undefined,
          );
    const content = reports.flatMap((report, index) => {
      if (report.workerId === workerId) return [];
      const heading = `Worker ${report.ticketId === undefined ? report.workerId : `${report.workerId} (${report.ticketId})`} finished:`;
      const part = parts.length === reports.length ? parts[index] : undefined;
      return [
        part?.startsWith(heading)
          ? part
          : `${heading}\n\nSee the Worker transcript for its report.`,
      ];
    });
    const [first] = kept;
    item.entry.data =
      kept.length === 1 && first !== undefined ? first : { type: "worker_reports", reports: kept };
    item.content = workerReportContent(content);
  }
  return withdrawn;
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
    whenBusy: "steer",
    onAbort: input.onAbort ?? "keep",
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    entry: {
      kind: NOTICE_ENTRY_KIND,
      data: input.data as unknown as JsonObject,
    },
  });
}
