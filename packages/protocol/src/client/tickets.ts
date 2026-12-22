import type { ProjectId, TicketId, WorkerId } from "../ids.ts";
import type { DeleteRequest } from "../schemas/common.ts";
import type { ListEntriesResponse } from "../schemas/conversation.ts";
import { SearchTicketsResponseSchema, TicketEventsResponseSchema } from "../schemas/events.ts";
import type { SearchTicketsQuery } from "../schemas/queries.ts";
import {
  DeleteTicketResponseSchema,
  type SetTicketAsideRequest,
  type StopTicketRequest,
  TicketAcceptancesResponseSchema,
  TicketMentionsResponseSchema,
  TicketResponseSchema,
  TicketResultResponseSchema,
  TicketResultsResponseSchema,
  WorkerTicketResponseSchema,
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
  const base = (projectId: ProjectId) => `/projects/${encodeURIComponent(projectId)}/tickets`;
  const path = (projectId: ProjectId, ticketId: TicketId) =>
    `${base(projectId)}/${encodeURIComponent(ticketId)}`;
  const workerPath = (projectId: ProjectId, ticketId: TicketId, workerId: WorkerId) =>
    `${path(projectId, ticketId)}/workers/${encodeURIComponent(workerId)}`;
  return {
    searchTickets: (projectId: ProjectId, query: SearchTicketsQuery, signal?: AbortSignal) =>
      transport.get(
        `${base(projectId)}${buildQuery({ q: query.q, limit: query.limit })}`,
        SearchTicketsResponseSchema,
        signal,
      ),
    getTicket: (projectId: ProjectId, ticketId: TicketId, signal?: AbortSignal) =>
      transport.get(path(projectId, ticketId), TicketResponseSchema, signal),
    stopTicket: (
      projectId: ProjectId,
      ticketId: TicketId,
      input: StopTicketRequest,
      signal?: AbortSignal,
    ) => transport.post(`${path(projectId, ticketId)}/stop`, TicketResponseSchema, input, signal),
    deleteTicket: (
      projectId: ProjectId,
      ticketId: TicketId,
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
    markTicketSeen: (projectId: ProjectId, ticketId: TicketId, signal?: AbortSignal) =>
      transport.post(`${path(projectId, ticketId)}/seen`, TicketResponseSchema, undefined, signal),
    setTicketAside: (
      projectId: ProjectId,
      ticketId: TicketId,
      input: SetTicketAsideRequest,
      signal?: AbortSignal,
    ) => transport.post(`${path(projectId, ticketId)}/aside`, TicketResponseSchema, input, signal),
    listTicketAcceptances: (
      projectId: ProjectId,
      ticketId: TicketId,
      opts?: { readonly before?: number; readonly limit?: number; readonly signal?: AbortSignal },
    ) =>
      transport.get(
        `${path(projectId, ticketId)}/acceptances${buildQuery({ before: opts?.before, limit: opts?.limit })}`,
        TicketAcceptancesResponseSchema,
        opts?.signal,
      ),
    listTicketMentions: (
      projectId: ProjectId,
      ticketId: TicketId,
      opts?: { readonly before?: number; readonly limit?: number; readonly signal?: AbortSignal },
    ) =>
      transport.get(
        `${path(projectId, ticketId)}/mentions${buildQuery({ before: opts?.before, limit: opts?.limit })}`,
        TicketMentionsResponseSchema,
        opts?.signal,
      ),
    listTicketResults: (
      projectId: ProjectId,
      ticketId: TicketId,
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
    getWorkerTicket: (projectId: ProjectId, workerId: WorkerId, signal?: AbortSignal) =>
      transport.get(
        `/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}`,
        WorkerTicketResponseSchema,
        signal,
      ),
    getTicketResult: (
      projectId: ProjectId,
      ticketId: TicketId,
      workerId: WorkerId,
      signal?: AbortSignal,
    ) =>
      transport.get(
        `${workerPath(projectId, ticketId, workerId)}/result`,
        TicketResultResponseSchema,
        signal,
      ),
    listTicketEvents: (
      projectId: ProjectId,
      ticketId: TicketId,
      opts?: { readonly before?: number; readonly limit?: number; readonly signal?: AbortSignal },
    ) =>
      transport.get(
        `${path(projectId, ticketId)}/events${buildQuery({ before: opts?.before, limit: opts?.limit })}`,
        TicketEventsResponseSchema,
        opts?.signal,
      ),
    listWorkerEntries: (
      projectId: ProjectId,
      ticketId: TicketId,
      workerId: WorkerId,
      opts?: ListEntriesOptions,
    ): Promise<ListEntriesResponse> =>
      listConversationEntries(
        transport,
        `${workerPath(projectId, ticketId, workerId)}/entries`,
        opts,
      ),
    streamWorker: (
      projectId: ProjectId,
      ticketId: TicketId,
      workerId: WorkerId,
      opts?: StreamConversationOptions,
    ): AsyncGenerator<ConversationStreamEvent> =>
      streamConversationView(
        transport,
        `${workerPath(projectId, ticketId, workerId)}/stream`,
        opts,
      ),
  };
}
