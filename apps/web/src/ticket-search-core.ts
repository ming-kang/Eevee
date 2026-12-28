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
  if (where === "worker" && workerId) return { id, workerId };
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

export function mergeTicketHits<T>(
  local: readonly TicketHit<T>[],
  remote: readonly TicketHit<T>[],
  query: string,
  idOf: (item: T) => TicketId,
): TicketHit<T>[] {
  const remoteById = new Map(remote.map((hit) => [idOf(hit.ticket), hit] as const));
  const seen = new Set<TicketId>();
  const merged: TicketHit<T>[] = [];
  for (const hit of local) {
    const id = idOf(hit.ticket);
    if (seen.has(id)) continue;
    seen.add(id);
    const match = remoteById.get(id)?.match ?? hit.match;
    merged.push({ ticket: hit.ticket, ...(match && { match }) });
  }
  for (const hit of remote) {
    const id = idOf(hit.ticket);
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(hit);
  }
  const wanted = ticketSearchId(query);
  if (!wanted) return merged;
  return merged.toSorted(
    (left, right) => Number(idOf(right.ticket) === wanted) - Number(idOf(left.ticket) === wanted),
  );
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
