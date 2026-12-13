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
import { type NoticeData, parseNoticeData } from "@eevee/protocol";
import { NOTICE_ENTRY_KIND } from "./docs.ts";
import { RouterOutboxDoc } from "./events.ts";

const REPORT_SEPARATOR = "\n\n---\n\n";
export const REPORT_BLOCK_SEPARATOR = REPORT_SEPARATOR.slice(0, -1);

export function ticketReportContent(parts: readonly string[]): UserMessage["content"] {
  return parts.length === 1
    ? (parts[0] ?? "")
    : parts.map((text, index) => ({
        type: "text",
        text: index === parts.length - 1 ? text : text + REPORT_BLOCK_SEPARATOR,
      }));
}

export function ticketReportHeading(report: {
  readonly ticketId: string;
  readonly status: string;
  readonly title?: string;
}): string {
  return `Ticket ${report.ticketId} [${report.status}]${report.title === undefined ? "" : ` ${report.title}`}:`;
}

export async function invalidateTicketReportsInTx(
  tx: Tx,
  ticketId: string,
  options: { readonly keepMessages?: boolean | undefined } = {},
): Promise<SubmissionId[]> {
  const buffered = await tx.doc(RouterOutboxDoc);
  for (let i = buffered.pending.length - 1; i >= 0; i--) {
    if (buffered.pending[i]?.ticketId === ticketId) buffered.pending.splice(i, 1);
  }
  const queued = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
  const withdrawn: SubmissionId[] = [];
  for (let i = queued.items.length - 1; i >= 0; i--) {
    const item = queued.items[i];
    if (item === undefined || item.mode === "write" || item.entry?.kind !== NOTICE_ENTRY_KIND)
      continue;
    const notice = parseNoticeData(item.entry.data);
    if (notice?.type === "ticket_message") {
      if (notice.ticketId === ticketId && !options.keepMessages) {
        withdrawn.push(item.id);
        queued.items.splice(i, 1);
      }
      continue;
    }
    if (notice?.type !== "ticket_report" && notice?.type !== "ticket_reports") continue;
    const reports = notice.type === "ticket_report" ? [notice] : notice.reports;
    const kept = reports.filter((report) => report.ticketId !== ticketId);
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
                : block.text.slice(0, -REPORT_BLOCK_SEPARATOR.length)
              : undefined,
          );
    const content = reports.flatMap((report, index) => {
      if (report.ticketId === ticketId) return [];
      const prefix = ticketReportHeading(report).slice(0, -1);
      const part = parts.length === reports.length ? parts[index] : undefined;
      return [
        part?.startsWith(prefix)
          ? part
          : `${ticketReportHeading(report)} see the Ticket for its report.`,
      ];
    });
    const [first] = kept;
    item.entry.data =
      kept.length === 1 && first !== undefined ? first : { type: "ticket_reports", reports: kept };
    item.content = ticketReportContent(content);
  }
  return withdrawn;
}

function backgroundNotice(data: NoticeData | undefined): boolean {
  switch (data?.type) {
    case "ticket_message":
      return true;
    case "ticket_report":
      return data.status !== "stopped";
    case "ticket_reports":
      return data.reports.every((report) => report.status !== "stopped");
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
