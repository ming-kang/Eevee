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
  formatReportId,
  type NoticeData,
  parseNoticeData,
  reportSpecLabel,
  type TicketReportNoticeData,
} from "@eevee/protocol";
import { NOTICE_ENTRY_KIND } from "./docs.ts";
import { RouterOutboxDoc } from "./events.ts";

import { formatEditedPaths } from "./worker-report.ts";

type WorkerSource = Pick<TicketReportNoticeData, "ticketId" | "conversationId" | "run">;
export type TicketNoticeScope = "all" | "deleted" | Pick<WorkerSource, "conversationId" | "run">;

function formatReport(report: TicketReportNoticeData): string {
  const { ticketId, status, title, conversationId, run, specVersion, body } = report;
  const spec =
    specVersion === undefined ? "" : `; ${reportSpecLabel(specVersion, report.currentSpecVersion)}`;
  const id = report.answerEntryId === undefined ? "" : `, ${formatReportId(run)}`;
  const heading = `Ticket ${ticketId} [${status}] ${title} (Worker ${conversationId}, run ${run}${id}${spec}):`;
  if (status === "stopped") return `${heading} stopped by the user from the board.`;
  if (status === "failed") return `${heading} ${body}`;
  return [heading, body, formatEditedPaths(report.editedPaths)].filter(Boolean).join("\n\n");
}

export function ticketReportNotice(reports: TicketReportNoticeData[]) {
  return {
    data: { type: "ticket_reports" as const, reports },
    content: reports.map(formatReport).join("\n\n---\n\n"),
  };
}

async function editQueuedNotices(
  tx: Tx,
  edit: (report: TicketReportNoticeData) => TicketReportNoticeData | undefined,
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
    } else if (notice?.type === "ticket_reports") {
      const updated = notice.reports.map(edit);
      if (updated.every((report, index) => report === notice.reports[index])) continue;
      const kept = updated.filter((report) => report !== undefined);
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
  return editQueuedNotices(tx, (report) => (matches(report) ? undefined : report), matches);
}

export async function refreshQueuedReportSpecs(
  tx: Tx,
  ticketId: string,
  currentSpecVersion: number,
): Promise<void> {
  await editQueuedNotices(tx, (report) =>
    report.ticketId === ticketId &&
    report.specVersion !== undefined &&
    report.currentSpecVersion !== currentSpecVersion
      ? { ...report, currentSpecVersion }
      : report,
  );
}

function backgroundNotice(data: NoticeData | undefined): boolean {
  switch (data?.type) {
    case "ticket_message":
      return true;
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
