import {
  isClosedTicket,
  QuestionId,
  type RouterQuestion,
  TicketId,
  type TicketSummary,
} from "@eevee/protocol";

export type TicketGroupId = "open" | "closed";

export function ticketQuery(value: string) {
  return value.trim().replace(/^#(\d+)$/, "t-$1");
}

export function selectedGroup(mode: string | undefined, firstHit?: TicketSummary): TicketGroupId {
  if (mode === "closed" || mode === "open") return mode;
  return firstHit && isClosedTicket(firstHit) ? "closed" : "open";
}

export function groupPending(questions: readonly RouterQuestion[]) {
  const pending = questions
    .filter(({ status }) => status === "pending")
    .sort((a, b) => a.createdAt - b.createdAt || QuestionId.number(a.id) - QuestionId.number(b.id));
  const byTicket = new Map<TicketId, RouterQuestion[]>();
  for (const item of pending) {
    if (!item.ticketId) continue;
    const group = byTicket.get(item.ticketId);
    if (group) group.push(item);
    else byTicket.set(item.ticketId, [item]);
  }
  return { pending, byTicket };
}

export function groupTickets(
  live: readonly TicketSummary[],
  older: readonly TicketSummary[] = [],
  order: "closedAt" | "rank" = "closedAt",
) {
  const rows = new Map(live.map((ticket) => [ticket.id, ticket]));
  for (const ticket of older) {
    if (isClosedTicket(ticket) && !rows.has(ticket.id)) rows.set(ticket.id, ticket);
  }
  const open: TicketSummary[] = [];
  const closed: TicketSummary[] = [];
  for (const ticket of rows.values()) (isClosedTicket(ticket) ? closed : open).push(ticket);
  if (order === "closedAt") {
    closed.sort(
      (a, b) =>
        (b.closedAt ?? 0) - (a.closedAt ?? 0) || TicketId.number(b.id) - TicketId.number(a.id),
    );
  }
  return { open, closed };
}

export function historyWindow(closed: readonly TicketSummary[], total: number, reconnects: number) {
  return JSON.stringify([total, reconnects, ...closed.map(({ id, closedAt }) => [id, closedAt])]);
}

export function pageRange(total: number, requested: number, size: number) {
  const pages = Math.max(1, Math.ceil(total / size));
  const page = Math.max(1, Math.min(requested, pages));
  const start = (page - 1) * size;
  return { page, pages, start, end: Math.min(start + size, total) };
}

export function pageAfterResize(total: number, page: number, size: number, nextSize: number) {
  return Math.floor(pageRange(total, page, size).start / nextSize) + 1;
}
