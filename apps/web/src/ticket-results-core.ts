import {
  type ConversationViewPayload,
  isReport,
  type ListEntriesResponse,
  TICKET_RESULT_PAGE_SIZE,
  type TicketEvent,
  type TicketId,
  type TicketResult,
  type TicketResultSummary,
  type TicketResultsQuery,
  type TicketResultsResponse,
  WorkerId,
} from "@eevee/protocol";
import type { Problem } from "./error-messages.ts";
import type { LocaleKey } from "./i18n-core.ts";
import type { ProjectFeedSignal, TimelineItem } from "./project-events-core.ts";

export type ReportTranscript = {
  kind: "record";
  workerId: WorkerId;
  entryId: number;
};

export function reportRecordView(
  target: ReportTranscript,
  { entries, nextCursor }: ListEntriesResponse,
): ConversationViewPayload | null {
  const conversationId = WorkerId.number(target.workerId);
  if (
    entries[0]?.id !== target.entryId ||
    entries.some((entry) => entry.conversationId !== conversationId)
  )
    return null;
  return {
    conversation: { id: conversationId },
    docs: {},
    entries: (nextCursor ? entries.slice(0, -1) : entries).toReversed(),
    before: nextCursor ? entries.at(-1)?.id : undefined,
  };
}

export function reportTranscript(
  result: Pick<TicketResultSummary, "workerId" | "entryRef">,
): ReportTranscript | undefined {
  const { entryRef, workerId } = result;
  if (entryRef?.conversationId !== WorkerId.number(workerId)) return;
  return { kind: "record", workerId, entryId: entryRef.entryId };
}

export function resolveTicketResult(
  result: TicketResult,
  workerId: WorkerId,
  view: "report" | "result",
) {
  if (result.workerId !== workerId) return null;
  if (result.entryRef && !reportTranscript(result)) return null;
  if (view === "report" && (!isReport(result) || result.text === undefined)) return null;
  return result;
}

export function ticketResultWorker(item: TimelineItem): WorkerId | undefined {
  if (item.kind === "event" && item.event.type === "run.ended" && !item.event.data.replyRef)
    return item.event.workerId;
}

export function earlierSpecVersion(
  recorded: number | undefined,
  current: number | undefined,
): number | undefined {
  return recorded !== undefined && current !== undefined && recorded !== current
    ? recorded
    : undefined;
}

export function ticketResultsStale(signal: ProjectFeedSignal, ticketId: TicketId): boolean {
  if (signal.type === "snapshot") return true;
  return signal.change.results.includes(ticketId);
}

export function mergeTicketResultPage(
  current: Pick<TicketResultsResponse, "results">,
  page: TicketResultsResponse,
): TicketResultsResponse {
  const results = new Map(current.results.map((result) => [result.workerId, result]));
  for (const result of page.results) results.set(result.workerId, result);
  return {
    results: [...results.values()].sort((left, right) => right.dispatchNo - left.dispatchNo),
    more: page.more,
  };
}

export function ticketResultsOutsideTimeline(
  results: readonly TicketResultSummary[],
  events: readonly TicketEvent[],
): TicketResultSummary[] {
  const timelineWorkers = new Set(
    events.flatMap((event) =>
      event.type === "run.ended" && event.workerId !== undefined ? [event.workerId] : [],
    ),
  );
  return results.filter((result) => !timelineWorkers.has(result.workerId));
}

export function ticketResultOutcomeLabel(
  result: Pick<TicketResultSummary, "outcome" | "description" | "entryRef">,
  available = !!result.entryRef,
): LocaleKey {
  if (result.outcome === "failed") return "Failed";
  if (result.outcome === "stopped") return "Stopped";
  if (result.outcome === "blocked") return "Blocked";
  if (isReport(result)) return "Report saved";
  return available ? "Reply received" : "Run ended";
}

export function ticketResultUnavailable(
  result: Pick<TicketResult, "outcome" | "text" | "entryRef">,
): "missing" | "failed" | "stopped" | undefined {
  if (result.entryRef && result.text !== undefined) return undefined;
  if (result.outcome === "failed") return "failed";
  if (result.outcome === "stopped") return "stopped";
  return "missing";
}

export function reportSummaryText(
  result: Pick<TicketResultSummary, "description" | "workerTitle" | "preview" | "failure">,
): string | undefined {
  const description = result.description?.trim();
  if (description) return description;
  const workerTitle = result.workerTitle?.trim();
  if (workerTitle) return workerTitle;
  return result.preview?.trim() || result.failure?.reason;
}

export function hasEarlierResults(index: {
  readonly visible: number;
  readonly more: boolean;
  readonly error?: Problem;
}) {
  return index.visible > 0 || index.more || !!index.error;
}

export async function loadTicketResultRange(
  fetchPage: (query: TicketResultsQuery) => Promise<TicketResultsResponse>,
  options: { readonly floor?: number; readonly before?: number } = {},
): Promise<TicketResultsResponse> {
  const collected: TicketResultSummary[] = [];
  let before = options.before;
  let more = false;
  for (;;) {
    const page = await fetchPage({
      limit: TICKET_RESULT_PAGE_SIZE,
      ...(before === undefined ? {} : { before }),
    });
    const floor = options.floor;
    const visible =
      floor === undefined ? page.results : page.results.filter((row) => row.dispatchNo >= floor);
    collected.push(...visible);
    more = page.more || visible.length < page.results.length;
    const oldest = page.results.at(-1)?.dispatchNo;
    if (options.floor === undefined || !page.more || oldest === undefined) break;
    if (oldest <= options.floor) break;
    if (before !== undefined && oldest >= before) break;
    before = oldest;
  }
  const results = new Map(collected.map((result) => [result.workerId, result]));
  return {
    results: [...results.values()].sort((left, right) => right.dispatchNo - left.dispatchNo),
    more,
  };
}
