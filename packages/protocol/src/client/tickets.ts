import type { DeleteRequest } from "../schemas/common.ts";
import {
  type CompactConversationRequest,
  CompactConversationResponseSchema,
  type ListEntriesResponse,
  type SendTicketRequest,
} from "../schemas/conversation.ts";
import { TicketEventsResponseSchema } from "../schemas/events.ts";
import {
  type CreateTicketRequest,
  DeleteTicketResponseSchema,
  ListTicketsResponseSchema,
  TicketResponseSchema,
  TicketResultResponseSchema,
  TicketResultsResponseSchema,
  type UpdateTicketRequest,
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
  return {
    listTickets: (projectId: string, signal?: AbortSignal) =>
      transport.get(base(projectId), ListTicketsResponseSchema, signal),
    getTicket: (projectId: string, ticketId: string, signal?: AbortSignal) =>
      transport.get(path(projectId, ticketId), TicketResponseSchema, signal),
    createTicket: (projectId: string, input: CreateTicketRequest, signal?: AbortSignal) =>
      transport.post(base(projectId), TicketResponseSchema, input, signal),
    updateTicket: (
      projectId: string,
      ticketId: string,
      input: UpdateTicketRequest,
      signal?: AbortSignal,
    ) => transport.patch(path(projectId, ticketId), TicketResponseSchema, input, signal),
    sendTicket: (
      projectId: string,
      ticketId: string,
      input: SendTicketRequest,
      signal?: AbortSignal,
    ) => transport.post(`${path(projectId, ticketId)}/send`, TicketResponseSchema, input, signal),
    compactTicket: (
      projectId: string,
      ticketId: string,
      input?: CompactConversationRequest,
      signal?: AbortSignal,
    ) =>
      transport.post(
        `${path(projectId, ticketId)}/run/compact`,
        CompactConversationResponseSchema,
        input,
        signal,
      ),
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
    listTicketResults: (
      projectId: string,
      ticketId: string,
      opts?: { readonly before?: number; readonly limit?: number; readonly signal?: AbortSignal },
    ) =>
      transport.get(
        `${path(projectId, ticketId)}/results${buildQuery({ before: opts?.before, limit: opts?.limit })}`,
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
      opts?: ListEntriesOptions,
    ): Promise<ListEntriesResponse> =>
      listConversationEntries(transport, `${path(projectId, ticketId)}/run/entries`, opts),
    streamTicketRun: (
      projectId: string,
      ticketId: string,
      opts?: StreamConversationOptions,
    ): AsyncGenerator<ConversationStreamEvent> =>
      streamConversationView(transport, `${path(projectId, ticketId)}/run/stream`, opts),
  };
}

export type TicketsClient = ReturnType<typeof createTicketsClient>;
