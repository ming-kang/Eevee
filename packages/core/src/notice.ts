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
  REPORT_BLOCK_SEPARATOR,
  ticketReportHeading,
  ticketReportParts,
} from "@eevee/protocol";
import { NOTICE_ENTRY_KIND } from "./docs.ts";
import { RouterOutboxDoc } from "./events.ts";

export function ticketReportContent(parts: readonly string[]): UserMessage["content"] {
  return parts.length === 1
    ? (parts[0] ?? "")
    : parts.map((text, index) => ({
        type: "text",
        text: index === parts.length - 1 ? text : text + REPORT_BLOCK_SEPARATOR,
      }));
}

type ReportPart = ReturnType<typeof ticketReportParts>[number];
type WorkerSource = { ticketId: string; conversationId: number; run: number };
export type TicketNoticeScope = "all" | "deleted" | Pick<WorkerSource, "conversationId" | "run">;

export function ticketReportNotice(parts: readonly ReportPart[]) {
  const first = parts[0];
  if (!first) throw new Error("A report notice needs at least one result.");
  const data =
    parts.length === 1
      ? first.report
      : { type: "ticket_reports" as const, reports: parts.map((part) => part.report) };
  const content = ticketReportContent(
    parts.map(
      ({ report, text }) => text || `${ticketReportHeading(report)} See the Ticket for its report.`,
    ),
  );
  return { data, content };
}

async function editQueuedNotices(
  tx: Tx,
  edit: (part: ReportPart) => ReportPart | undefined,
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
    } else if (notice?.type === "ticket_report" || notice?.type === "ticket_reports") {
      const reports = notice.type === "ticket_report" ? [notice] : notice.reports;
      const parts = ticketReportParts(reports, item.content);
      const updated = parts.map(edit);
      if (updated.every((part, index) => part === parts[index])) continue;
      const kept = updated.filter((part) => part !== undefined);
      if (kept.length) {
        const { data, content } = ticketReportNotice(kept);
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

export async function invalidateTicketReportsInTx(
  tx: Tx,
  ticketId: string,
  scope: TicketNoticeScope,
): Promise<SubmissionId[]> {
  const matches = (source: WorkerSource) =>
    source.ticketId === ticketId &&
    (typeof scope === "string" ||
      (source.conversationId === scope.conversationId && source.run === scope.run));
  const buffered = await tx.doc(RouterOutboxDoc);
  for (let i = buffered.pending.length - 1; i >= 0; i--) {
    const item = buffered.pending[i];
    if (item && matches(item)) buffered.pending.splice(i, 1);
  }
  return editQueuedNotices(tx, (part) => (matches(part.report) ? undefined : part), matches);
}

export async function refreshQueuedReportSpecs(
  tx: Tx,
  ticketId: string,
  currentSpecVersion: number,
): Promise<void> {
  await editQueuedNotices(tx, (part) => {
    const { report, text } = part;
    if (
      report.ticketId !== ticketId ||
      report.specVersion === undefined ||
      report.currentSpecVersion === currentSpecVersion
    )
      return part;
    const next = { ...report, currentSpecVersion };
    const header = ticketReportHeading(report);
    const body = text.startsWith(header)
      ? text.slice(header.length)
      : " See the Ticket for its report.";
    return { report: next, text: ticketReportHeading(next) + body };
  });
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
