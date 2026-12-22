import {
  type ConversationViewPayload,
  type EeveeEvent,
  type ListEntriesResponse,
  TICKET_RESULT_PAGE_SIZE,
  type TicketId,
  type TicketResult,
  type TicketResultSummary,
  type TicketResultsQuery,
  type TicketResultsResponse,
  WorkerId,
} from "@eevee/protocol";
import { plainText } from "./markdown-text.ts";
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

export function reportTranscript(result: TicketResultSummary): ReportTranscript | undefined {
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
  if (view === "report" && (!result.entryRef || result.text === undefined)) return null;
  return result;
}

export function ticketResultWorker(item: TimelineItem): WorkerId | undefined {
  return item.kind === "event" && item.event.type === "run.ended" ? item.event.workerId : undefined;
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
  events: readonly EeveeEvent[],
): TicketResultSummary[] {
  const timelineWorkers = new Set(
    events.flatMap((event) =>
      event.type === "run.ended" && event.workerId !== undefined ? [event.workerId] : [],
    ),
  );
  return results.filter((result) => !timelineWorkers.has(result.workerId));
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

const REASON_LIMIT = 160;

export function reportReason(
  results: readonly TicketResultSummary[],
  workerId: WorkerId,
): string | undefined {
  const result = results.find((item) => item.workerId === workerId);
  const text = result?.description?.trim() || plainText(result?.preview ?? "");
  const characters = [...text];
  return characters.length > REASON_LIMIT
    ? `${characters.slice(0, REASON_LIMIT).join("")}…`
    : text || undefined;
}

export function hasEarlierResults(index: {
  readonly visible: number;
  readonly more: boolean;
  readonly error: string;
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
