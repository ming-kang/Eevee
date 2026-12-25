import {
  type RouterQuestion,
  type SearchTicketsResponse,
  searchTicketRows,
  type TicketSummary as Ticket,
  type TicketHit,
  type TicketId,
  type TicketMatch,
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
): TicketHit<Ticket>[] {
  const pending = Map.groupBy(
    questions.filter(({ status }) => status === "pending"),
    ({ ticketId }) => ticketId,
  );
  const rows = tickets.map((ticket) => ({ ...ticket, content: ticket.preview ?? "" }));
  const original = new Map(tickets.map((ticket) => [ticket.id, ticket]));
  return searchTicketRows(rows, query, (ticket) => {
    const { preview, lastWorker } = ticket;
    const workers = lastWorker
      ? [
          {
            id: lastWorker.workerId,
            title: lastWorker.title,
            summary: lastWorker.text,
            failure: lastWorker.failure,
          },
        ]
      : [];
    return ticketSearchText({ content: preview ?? "" }, workers, pending.get(ticket.id) ?? []);
  }).flatMap(({ ticket, match }) => {
    const source = original.get(ticket.id);
    return source ? [{ ticket: source, ...(match && { match }) }] : [];
  });
}

export function matchSelection({ ticketId: id, where, workerId }: TicketMatch) {
  if (where === "worker" && workerId) return { id, tab: "workers" as const, workerId };
  return { id };
}

export function highlightParts(text: string, query: string): { text: string; hit: boolean }[] {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [{ text, hit: false }];
  const pattern = words
    .toSorted((left, right) => right.length - left.length)
    .map((word) => word.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"))
    .join("|");
  return text
    .split(new RegExp(`(${pattern})`, "giu"))
    .map((part, index) => ({ text: part, hit: index % 2 === 1 }))
    .filter((part) => part.text);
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
