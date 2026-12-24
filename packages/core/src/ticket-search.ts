import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader } from "@earendil-works/pi-durable";
import {
  currentAcceptance,
  replySummary,
  type SearchTicketsQuery,
  type SearchTicketsResponse,
  searchTicketRows,
  TICKET_SEARCH_LIMIT,
  ticketSearchText,
} from "@eevee/protocol";
import { readRouterQuestions } from "./docs.ts";
import { ticketRow } from "./project-history.ts";
import { listStoredTickets } from "./ticket-store.ts";

export async function searchTickets(
  reader: DocumentReader,
  { q, limit = TICKET_SEARCH_LIMIT }: SearchTicketsQuery,
  context: Context,
): Promise<SearchTicketsResponse> {
  const [tickets, pending] = await Promise.all([
    listStoredTickets(reader, context),
    readRouterQuestions(reader, context, "pending"),
  ]);
  const questions = Map.groupBy(pending, ({ ticketId }) => ticketId);
  const found = searchTicketRows(tickets, q, (ticket) =>
    ticketSearchText(
      { ...ticket, acceptance: currentAcceptance(ticket) },
      ticket.workers.map((worker) => ({ ...worker, summary: replySummary(worker) })),
      questions.get(ticket.id) ?? [],
    ),
  );
  const shown = found.slice(0, limit);
  return {
    tickets: shown.map(({ ticket }) => ticketRow(ticket)),
    matches: shown.flatMap(({ match }) => match ?? []),
    more: found.length > limit,
  };
}
