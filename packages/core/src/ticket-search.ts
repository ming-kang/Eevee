import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader } from "@earendil-works/pi-durable";
import {
  type SearchTicketsQuery,
  type SearchTicketsResponse,
  searchTicketRows,
  summarizeTicket,
  TICKET_SEARCH_LIMIT,
  ticketSearchText,
} from "@eevee/protocol";
import { readRouterQuestions } from "./docs.ts";
import { readTicketTaskCounts } from "./task-events.ts";
import { listStoredTickets } from "./ticket-store.ts";
import { readWorkerActivities, toTicket } from "./views.ts";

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
      ticket,
      ticket.workers.map((worker) => ({
        id: worker.id,
        title: worker.title,
        ...(worker.reply?.summary === undefined ? {} : { summary: worker.reply.summary }),
        ...(worker.failure === undefined ? {} : { failure: worker.failure }),
      })),
      questions.get(ticket.id) ?? [],
    ),
  );
  const shown = found.slice(0, limit);
  return {
    tickets: await Promise.all(
      shown.map(async ({ ticket }) =>
        summarizeTicket(
          toTicket(
            ticket,
            await readWorkerActivities(reader, ticket, context),
            await readTicketTaskCounts(reader, ticket, context),
          ),
        ),
      ),
    ),
    matches: shown.flatMap(({ match }) => match ?? []),
    more: found.length > limit,
  };
}
