import type { TicketSummary as Ticket, TicketWorkerProgress } from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";
import type { TimelineTarget } from "./project-events-core.ts";
import type { ReportTranscript } from "./ticket-results-core.ts";

export type TicketPanel = TimelineTarget | ReportTranscript | { kind: "new" };

export type BoardSelection = {
  kind: "ticket";
  id: string;
  resultFocus?: { run: number };
  services?: true;
};

const ACTIVE_TICKET_STATUSES: ReadonlySet<Ticket["status"]> = new Set(["running", "stopping"]);
const CLOSED_TICKET_STATUSES: ReadonlySet<Ticket["status"]> = new Set(["stopped", "done"]);

export const TICKET_STATUS_LABELS = {
  draft: "Draft",
  running: "Running",
  stopping: "Stopping",
  review: "Ready for review",
  blocked: "Blocked",
  stopped: "Stopped",
  failed: "Failed",
  done: "Done",
} as const satisfies Record<Ticket["status"], LocaleKey>;

export function isClosedTicket(ticket: Pick<Ticket, "status">) {
  return CLOSED_TICKET_STATUSES.has(ticket.status);
}

export function canMarkTicketDone(ticket: Pick<Ticket, "status" | "activeTasks">): boolean {
  return (
    !CLOSED_TICKET_STATUSES.has(ticket.status) &&
    !ACTIVE_TICKET_STATUSES.has(ticket.status) &&
    ticket.activeTasks === 0
  );
}

export function ticketNoticeSelection(
  ticketId: string,
  tickets: readonly Ticket[],
  run?: number,
): BoardSelection | undefined {
  const ticket = tickets.find((item) => item.id === ticketId);
  return (
    ticket && {
      kind: "ticket",
      id: ticket.id,
      ...(run !== undefined && { resultFocus: { run } }),
    }
  );
}

export function resolveBoardSelection(selection: BoardSelection, tickets: Ticket[]) {
  const ticket = tickets.find((item) => item.id === selection.id);
  return (
    ticket && {
      ticket,
      resultFocus: selection.resultFocus,
      ...(selection.services && { services: true as const }),
    }
  );
}

export function workerProgressSummary(
  workers: readonly TicketWorkerProgress[] | undefined,
): string | undefined {
  if (!workers?.length) return undefined;
  const chosen = workers.find((worker) => worker.progress?.trim()) ?? workers[0];
  return chosen?.progress?.trim() || chosen?.title.trim() || undefined;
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
    progress: workerProgressSummary(ticket.workerProgress),
  };
}
