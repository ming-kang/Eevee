import type { DeleteRequest } from "../schemas/common.ts";
import type { ListEntriesResponse } from "../schemas/conversation.ts";
import { TicketEventsResponseSchema } from "../schemas/events.ts";
import {
  DeleteTicketResponseSchema,
  ListTicketsResponseSchema,
  type StopTicketRequest,
  TicketAcceptancesResponseSchema,
  TicketMentionsResponseSchema,
  TicketResponseSchema,
  TicketResultResponseSchema,
  TicketResultsResponseSchema,
} from "../schemas/ticket.ts";
import {
  type ConversationStreamEvent,
  type ListEntriesOptions,
  listConversationEntries,
  type StreamConversationOptions,
  streamConversationView,
} from "./conversation-stream.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

export function createTicketsClient(transport: HttpTransport) {
  const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/tickets`;
  const path = (projectId: string, ticketId: string) =>
    `${base(projectId)}/${encodeURIComponent(ticketId)}`;
  const workerPath = (projectId: string, ticketId: string, conversationId: number) =>
    `${path(projectId, ticketId)}/workers/${conversationId}`;
  return {
    listTickets: (projectId: string, signal?: AbortSignal) =>
      transport.get(base(projectId), ListTicketsResponseSchema, signal),
    getTicket: (projectId: string, ticketId: string, signal?: AbortSignal) =>
      transport.get(path(projectId, ticketId), TicketResponseSchema, signal),
    stopTicket: (
      projectId: string,
      ticketId: string,
      input: StopTicketRequest,
      signal?: AbortSignal,
    ) => transport.post(`${path(projectId, ticketId)}/stop`, TicketResponseSchema, input, signal),
    deleteTicket: (
      projectId: string,
      ticketId: string,
      input?: DeleteRequest,
      signal?: AbortSignal,
    ) =>
      transport.requestJson(
        "DELETE",
        path(projectId, ticketId),
        DeleteTicketResponseSchema,
        input,
        signal,
      ),
    markTicketSeen: (projectId: string, ticketId: string, signal?: AbortSignal) =>
      transport.post(`${path(projectId, ticketId)}/seen`, TicketResponseSchema, undefined, signal),
    listTicketAcceptances: (
      projectId: string,
      ticketId: string,
      opts?: { readonly before?: number; readonly limit?: number; readonly signal?: AbortSignal },
    ) =>
      transport.get(
        `${path(projectId, ticketId)}/acceptances${buildQuery({ before: opts?.before, limit: opts?.limit })}`,
        TicketAcceptancesResponseSchema,
        opts?.signal,
      ),
    listTicketMentions: (
      projectId: string,
      ticketId: string,
      opts?: { readonly before?: number; readonly limit?: number; readonly signal?: AbortSignal },
    ) =>
      transport.get(
        `${path(projectId, ticketId)}/mentions${buildQuery({ before: opts?.before, limit: opts?.limit })}`,
        TicketMentionsResponseSchema,
        opts?.signal,
      ),
    listTicketResults: (
      projectId: string,
      ticketId: string,
      opts?: {
        readonly before?: number;
        readonly limit?: number;
        readonly reportsOnly?: boolean;
        readonly signal?: AbortSignal;
      },
    ) =>
      transport.get(
        `${path(projectId, ticketId)}/results${buildQuery({ before: opts?.before, limit: opts?.limit, reportsOnly: opts?.reportsOnly })}`,
        TicketResultsResponseSchema,
        opts?.signal,
      ),
    getTicketResult: (projectId: string, ticketId: string, run: number, signal?: AbortSignal) =>
      transport.get(
        `${path(projectId, ticketId)}/results/${run}`,
        TicketResultResponseSchema,
        signal,
      ),
    listTicketEvents: (
      projectId: string,
      ticketId: string,
      opts?: { readonly before?: number; readonly limit?: number; readonly signal?: AbortSignal },
    ) =>
      transport.get(
        `${path(projectId, ticketId)}/events${buildQuery({ before: opts?.before, limit: opts?.limit })}`,
        TicketEventsResponseSchema,
        opts?.signal,
      ),
    listTicketRunEntries: (
      projectId: string,
      ticketId: string,
      conversationId: number,
      opts?: ListEntriesOptions,
    ): Promise<ListEntriesResponse> =>
      listConversationEntries(
        transport,
        `${workerPath(projectId, ticketId, conversationId)}/entries`,
        opts,
      ),
    streamTicketRun: (
      projectId: string,
      ticketId: string,
      conversationId: number,
      opts?: StreamConversationOptions,
    ): AsyncGenerator<ConversationStreamEvent> =>
      streamConversationView(
        transport,
        `${workerPath(projectId, ticketId, conversationId)}/stream`,
        opts,
      ),
  };
}
