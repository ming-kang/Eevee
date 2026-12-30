import type { ProjectId, TicketId, WorkerId } from "../ids.ts";
import { SearchTicketsResponseSchema } from "../schemas/events.ts";
import type { SearchTicketsQuery } from "../schemas/queries.ts";
import {
  CloseWorkerResponseSchema,
  DeleteTicketResponseSchema,
  TicketMentionsResponseSchema,
  type TicketMutationRequest,
  TicketResponseSchema,
  WorkerResultSchema,
  WorkerTicketResponseSchema,
} from "../schemas/ticket.ts";
import { WorkerMessagesPageSchema, type WorkerMessagesQuery } from "../schemas/worker-messages.ts";
import { agentPath } from "./agent.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

export function createTicketsClient(transport: HttpTransport) {
  const base = (projectId: ProjectId) => `/projects/${encodeURIComponent(projectId)}/tickets`;
  const path = (projectId: ProjectId, ticketId: TicketId) =>
    `${base(projectId)}/${encodeURIComponent(ticketId)}`;
  const workerPath = (projectId: ProjectId, ticketId: TicketId, workerId: WorkerId) =>
    agentPath(projectId, { kind: "worker", ticketId, workerId });
  return {
    searchTickets: (projectId: ProjectId, query: SearchTicketsQuery, signal?: AbortSignal) =>
      transport.get(
        `${base(projectId)}${buildQuery({ q: query.q, limit: query.limit })}`,
        SearchTicketsResponseSchema,
        signal,
      ),
    getTicket: (projectId: ProjectId, ticketId: TicketId, signal?: AbortSignal) =>
      transport.get(path(projectId, ticketId), TicketResponseSchema, signal),
    openTicket: (
      projectId: ProjectId,
      ticketId: TicketId,
      input: TicketMutationRequest,
      signal?: AbortSignal,
    ) => transport.post(`${path(projectId, ticketId)}/open`, TicketResponseSchema, input, signal),
    closeTicket: (
      projectId: ProjectId,
      ticketId: TicketId,
      input: TicketMutationRequest,
      signal?: AbortSignal,
    ) => transport.post(`${path(projectId, ticketId)}/close`, TicketResponseSchema, input, signal),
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
    deleteTicket: (
      projectId: ProjectId,
      ticketId: TicketId,
      input: TicketMutationRequest,
      signal?: AbortSignal,
    ) =>
      transport.requestJson(
        "DELETE",
        path(projectId, ticketId),
        DeleteTicketResponseSchema,
        input,
        signal,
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
    getWorkerTicket: (projectId: ProjectId, workerId: WorkerId, signal?: AbortSignal) =>
      transport.get(
        `/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}`,
        WorkerTicketResponseSchema,
        signal,
      ),
    getWorkerMessages: (
      projectId: ProjectId,
      ticketId: TicketId,
      workerId: WorkerId,
      query: WorkerMessagesQuery = {},
      signal?: AbortSignal,
    ) =>
      transport.get(
        `${workerPath(projectId, ticketId, workerId)}/messages${buildQuery(query)}`,
        WorkerMessagesPageSchema,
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
  };
}
