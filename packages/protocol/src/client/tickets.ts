import type { ProjectId, TicketId, WorkerId } from "../ids.ts";
import type { ListEntriesResponse } from "../schemas/conversation.ts";
import { SearchTicketsResponseSchema, TicketEventsResponseSchema } from "../schemas/events.ts";
import type { SearchTicketsQuery } from "../schemas/queries.ts";
import {
  CloseTicketCascadeResponseSchema,
  CloseWorkerResponseSchema,
  DeleteTicketResponseSchema,
  TicketMentionsResponseSchema,
  TicketResponseSchema,
  type TicketTextEditRequest,
  WorkerResultSchema,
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
    openTicket: (projectId: ProjectId, ticketId: TicketId, signal?: AbortSignal) =>
      transport.post(`${path(projectId, ticketId)}/open`, TicketResponseSchema, {}, signal),
    closeTicket: (projectId: ProjectId, ticketId: TicketId, signal?: AbortSignal) =>
      transport.post(`${path(projectId, ticketId)}/close`, TicketResponseSchema, {}, signal),
    editTicket: (
      projectId: ProjectId,
      ticketId: TicketId,
      input: TicketTextEditRequest,
      signal?: AbortSignal,
    ) => transport.post(`${path(projectId, ticketId)}/edit`, TicketResponseSchema, input, signal),
    closeWorker: (
      projectId: ProjectId,
      ticketId: TicketId,
      workerId: WorkerId,
      options?: { readonly stopTasks?: boolean; readonly signal?: AbortSignal },
    ) =>
      transport.post(
        `${workerPath(projectId, ticketId, workerId)}/close`,
        CloseWorkerResponseSchema,
        options?.stopTasks ? { stopTasks: true } : {},
        options?.signal,
      ),
    closeTicketCascade: (
      projectId: ProjectId,
      ticketId: TicketId,
      options?: { readonly stopTasks?: boolean; readonly signal?: AbortSignal },
    ) =>
      transport.post(
        `${path(projectId, ticketId)}/close-cascade`,
        CloseTicketCascadeResponseSchema,
        options?.stopTasks ? { stopTasks: true } : {},
        options?.signal,
      ),
    deleteTicket: (projectId: ProjectId, ticketId: TicketId, signal?: AbortSignal) =>
      transport.del(path(projectId, ticketId), DeleteTicketResponseSchema, signal),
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
    getWorkerTicket: (projectId: ProjectId, workerId: WorkerId, signal?: AbortSignal) =>
      transport.get(
        `/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}`,
        WorkerTicketResponseSchema,
        signal,
      ),
    getWorkerResult: (
      projectId: ProjectId,
      ticketId: TicketId,
      workerId: WorkerId,
      signal?: AbortSignal,
    ) =>
      transport.get(
        `${workerPath(projectId, ticketId, workerId)}/result`,
        WorkerResultSchema,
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
