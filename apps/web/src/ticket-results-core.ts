import {
  type ConversationViewPayload,
  type EeveeEvent,
  formatReportId,
  type ListEntriesResponse,
  TICKET_RESULT_PAGE_SIZE,
  type TicketResult,
  type TicketResultSummary,
  type TicketResultsQuery,
  type TicketResultsResponse,
} from "@eevee/protocol";
import type { TimelineItem } from "./project-events-core.ts";

export type ReportDescriptionUpdate = {
  readonly run: number;
  readonly conversationId: number;
  readonly description: string;
  readonly accepted?: boolean;
};

export type ReportTranscript = {
  kind: "record";
  conversationId: number;
  run: number;
  entryId: number;
};

export function reportRecordView(
  target: ReportTranscript,
  { entries, nextCursor }: ListEntriesResponse,
): ConversationViewPayload | null {
  if (
    entries[0]?.id !== target.entryId ||
    entries.some((entry) => entry.conversationId !== target.conversationId)
  )
    return null;
  return {
    conversation: { id: target.conversationId },
    docs: {},
    entries: entries.toReversed(),
    before: nextCursor ? entries.at(-1)?.id : undefined,
  };
}

export function reportTranscript(result: TicketResultSummary): ReportTranscript | undefined {
  const { entryRef, conversationId, run } = result;
  if (entryRef?.conversationId !== conversationId) return;
  return { kind: "record", conversationId, run, entryId: entryRef.entryId };
}

export function ticketResultRun(item: TimelineItem): number | undefined {
  return item.kind === "event" && item.event.type === "run.ended" ? item.event.run : undefined;
}

export function earlierSpecVersion(
  recorded: number | undefined,
  current: number | undefined,
): number | undefined {
  return recorded !== undefined && current !== undefined && recorded !== current
    ? recorded
    : undefined;
}

export function mergeTicketResultPage(
  current: Pick<TicketResultsResponse, "results">,
  page: TicketResultsResponse,
  updates: readonly ReportDescriptionUpdate[] = [],
): TicketResultsResponse {
  const results = new Map(current.results.map((result) => [result.run, result]));
  for (const result of page.results) results.set(result.run, result);
  for (const update of updates) {
    const row = results.get(update.run);
    if (row?.conversationId === update.conversationId) {
      results.set(row.run, {
        ...row,
        description: update.description,
        ...(update.accepted === undefined ? {} : { accepted: update.accepted }),
      });
    }
  }
  return {
    results: [...results.values()].sort((left, right) => right.run - left.run),
    more: page.more,
  };
}

export function ticketResultsOutsideTimeline(
  results: readonly TicketResultSummary[],
  events: readonly EeveeEvent[],
): TicketResultSummary[] {
  const timelineRuns = new Set(
    events.flatMap((event) =>
      event.type === "run.ended" && event.run !== undefined ? [event.run] : [],
    ),
  );
  return results.filter((result) => !timelineRuns.has(result.run));
}

export function ticketResultUnavailable(
  result: Pick<TicketResult, "outcome" | "text">,
): "missing" | "failed" | "stopped" | undefined {
  if (result.text !== undefined) return undefined;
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

export function reportIndexLabel(
  result: Pick<TicketResultSummary, "run" | "description" | "workerTitle" | "preview" | "failure">,
): string {
  const id = formatReportId(result.run);
  const summary = reportSummaryText(result);
  return summary ? `${id} · ${summary}` : id;
}

export function applyReportDescription(
  results: TicketResultSummary[],
  update: ReportDescriptionUpdate,
): TicketResultSummary[] {
  const index = results.findIndex(
    (row) => row.run === update.run && row.conversationId === update.conversationId,
  );
  const row = results[index];
  if (
    !row ||
    (row.description === update.description &&
      (update.accepted === undefined || row.accepted === update.accepted))
  )
    return results;
  return results.with(index, {
    ...row,
    description: update.description,
    ...(update.accepted === undefined ? {} : { accepted: update.accepted }),
  });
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
      floor === undefined ? page.results : page.results.filter((row) => row.run >= floor);
    collected.push(...visible);
    more = page.more || visible.length < page.results.length;
    const oldest = page.results.at(-1)?.run;
    if (options.floor === undefined || !page.more || oldest === undefined) break;
    if (oldest <= options.floor) break;
    if (before !== undefined && oldest >= before) break;
    before = oldest;
  }
  const results = new Map(collected.map((result) => [result.run, result]));
  return {
    results: [...results.values()].sort((left, right) => right.run - left.run),
    more,
  };
}
