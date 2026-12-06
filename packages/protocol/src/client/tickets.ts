import {
  type CreateTicketRequest,
  DeleteTicketResponseSchema,
  ListTicketsResponseSchema,
  TicketResponseSchema,
  type UpdateTicketRequest,
} from "../schemas/ticket.ts";
import type { HttpTransport } from "./transport.ts";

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
    deleteTicket: (projectId: string, ticketId: string, signal?: AbortSignal) =>
      transport.del(path(projectId, ticketId), DeleteTicketResponseSchema, signal),
  };
}

export type TicketsClient = ReturnType<typeof createTicketsClient>;
