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
  SendTicketResponseSchema,
  TicketAcceptancesResponseSchema,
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
  const workerPath = (projectId: string, ticketId: string, conversationId: number) =>
    `${path(projectId, ticketId)}/workers/${conversationId}`;
  return {
    listTickets: (projectId: string, signal?: AbortSignal) =>
      transport.get(base(projectId), ListTicketsResponseSchema, signal),
    getTicket: (projectId: string, ticketId: string, signal?: AbortSignal) =>
      transport.get(path(projectId, ticketId), TicketResponseSchema, signal),
    getTicketOverview: (projectId: string, ticketId: string, signal?: AbortSignal) =>
      transport.get(
        `${path(projectId, ticketId)}?includeReport=false`,
        TicketResponseSchema,
        signal,
      ),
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
    ) =>
      transport.post(`${path(projectId, ticketId)}/send`, SendTicketResponseSchema, input, signal),
    compactTicket: (
      projectId: string,
      ticketId: string,
      conversationId: number,
      input?: CompactConversationRequest,
      signal?: AbortSignal,
    ) =>
      transport.post(
        `${workerPath(projectId, ticketId, conversationId)}/compact`,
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

export type TicketsClient = ReturnType<typeof createTicketsClient>;
