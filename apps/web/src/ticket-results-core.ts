import type {
  EeveeEvent,
  TicketResult,
  TicketResultSummary,
  TicketResultsResponse,
} from "@eevee/protocol";
import type { TimelineItem } from "./project-events-core.ts";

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
): TicketResultsResponse {
  const results = new Map(current.results.map((result) => [result.run, result]));
  for (const result of page.results) results.set(result.run, result);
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
