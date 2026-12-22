import {
  type RouterQuestion,
  type SearchTicketsResponse,
  searchTicketRows,
  type TicketSummary as Ticket,
  type TicketId,
  ticketSearchId,
  ticketSearchText,
} from "@eevee/protocol";
import type { Problem } from "./error-messages.ts";
import type { ProjectFeedSignal } from "./project-events-core.ts";

export type TicketSearchResult = SearchTicketsResponse & {
  readonly query: string;
  readonly error?: Problem;
};

export function localTicketMatches(
  tickets: readonly Ticket[],
  query: string,
  questions: readonly RouterQuestion[],
): Ticket[] {
  const pending = Map.groupBy(
    questions.filter(({ status }) => status === "pending"),
    ({ ticketId }) => ticketId,
  );
  return searchTicketRows(tickets, query, (ticket) => {
    const { preview, workerProgress = [], stuck } = ticket;
    const workers = [
      ...workerProgress,
      ...(stuck ? [{ ...stuck, summary: stuck.reason }] : []),
    ].map((worker) => ({ ...worker, id: worker.workerId }));
    return ticketSearchText({ ...ticket, body: preview }, workers, pending.get(ticket.id) ?? []);
  });
}

export function visibleSearch(
  result: TicketSearchResult | undefined,
  query: string,
): TicketSearchResult | undefined {
  return result && query.startsWith(result.query) ? result : undefined;
}

export function forgetDeletedMatches(
  result: TicketSearchResult | undefined,
  signal: ProjectFeedSignal,
): TicketSearchResult | undefined {
  if (!result || signal.type !== "change") return result;
  const removed = new Set(signal.change.removedTicketIds);
  return result.tickets.some(({ id }) => removed.has(id))
    ? { ...result, tickets: result.tickets.filter(({ id }) => !removed.has(id)) }
    : result;
}

export function appendMatches<T>(
  shown: readonly T[],
  found: readonly T[],
  query: string,
  ticketId: (item: T) => TicketId | undefined,
  at = shown.length,
): T[] {
  const present = new Set(shown.map(ticketId));
  const added = found.filter((item) => !present.has(ticketId(item)));
  const wanted = ticketSearchId(query);
  const exact = added.filter((item) => wanted !== undefined && ticketId(item) === wanted);
  return [
    ...exact,
    ...shown.slice(0, at),
    ...added.filter((x) => !exact.includes(x)),
    ...shown.slice(at),
  ];
}
