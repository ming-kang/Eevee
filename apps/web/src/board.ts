import type { TicketSummary as Ticket } from "@eevee/protocol";

export type BoardSelection = { kind: "ticket"; id: string };

export const ACTIVE_TICKET_STATUSES: ReadonlySet<Ticket["status"]> = new Set([
  "running",
  "stopping",
]);
export const CLOSED_TICKET_STATUSES: ReadonlySet<Ticket["status"]> = new Set(["stopped", "done"]);

export function isClosedTicket(ticket: Pick<Ticket, "status">) {
  return CLOSED_TICKET_STATUSES.has(ticket.status);
}

export function ticketNoticeSelection(
  ticketId: string,
  tickets: Ticket[],
): BoardSelection | undefined {
  const ticket = tickets.find((item) => item.id === ticketId);
  return ticket && { kind: "ticket", id: ticket.id };
}

export function resolveBoardSelection(selection: BoardSelection, tickets: Ticket[]) {
  const ticket = tickets.find((item) => item.id === selection.id);
  return ticket && { ticket };
}

export function activeBoardWork(tickets: Ticket[]) {
  const active = tickets.filter(({ status }) => ACTIVE_TICKET_STATUSES.has(status));
  if (!active.length) return undefined;
  const ticket = active.reduce((latest, item) =>
    item.updatedAt > latest.updatedAt ? item : latest,
  );
  return {
    count: active.length,
    selection: { kind: "ticket", id: ticket.id } satisfies BoardSelection,
    title: ticket.title,
    progress: ticket.progress,
  };
}
