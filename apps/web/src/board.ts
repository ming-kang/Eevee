import {
  isClosedTicket,
  type TicketSummary as Ticket,
  type TicketId,
  type TicketWorker,
  ticketTitle,
  type WorkerId,
} from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";
import type { TimelineTarget } from "./project-events-core.ts";
import type { MessageFocus, QuoteAnchor } from "./quote.ts";

export type TicketPanel = TimelineTarget;

export const TICKET_TABS = {
  overview: "Overview",
  workers: "Workers",
  timeline: "Timeline",
} as const satisfies Record<string, LocaleKey>;

export type TicketTab = keyof typeof TICKET_TABS;

export type BoardSelection = {
  id: TicketId;
  section?: Exclude<TicketTab, "overview">;
  result?: { workerId: WorkerId };
  messageFocus?: MessageFocus;
  panel?: TicketPanel;
  tasks?: true;
};

export function nextTicketTab(key: string, current: TicketTab): TicketTab | undefined {
  const tabs = Object.keys(TICKET_TABS) as TicketTab[];
  const index = tabs.indexOf(current);
  switch (key) {
    case "ArrowRight":
      return tabs[(index + 1) % tabs.length];
    case "ArrowLeft":
      return tabs.at(index - 1);
    case "Home":
      return tabs[0];
    case "End":
      return tabs.at(-1);
    default:
      return undefined;
  }
}

export function ticketAnchor(ticket: {
  id: TicketId;
  title?: string;
  content?: string;
}): QuoteAnchor {
  return {
    kind: "ticket",
    ticketId: ticket.id,
    title: ticket.title ?? (ticketTitle(ticket.content ?? "") || ticket.id),
  };
}

export type TicketState = "question" | "running" | "open" | "closed";

export function ticketState(
  ticket: Pick<Ticket, "closedAt" | "activity">,
  waitingForUser = false,
): TicketState {
  if (waitingForUser && !isClosedTicket(ticket)) return "question";
  if (isClosedTicket(ticket)) return "closed";
  return ticket.activity === "running" ? "running" : "open";
}

export const TICKET_STATE_LABELS = {
  question: "Waiting for you",
  running: "Running",
  open: "Open",
  closed: "Closed",
} as const satisfies Record<TicketState, LocaleKey>;

export type WorkerActivityState = "running" | "idle" | "closed";

export function workerActivityState(
  worker: Pick<TicketWorker, "closedAt" | "activity">,
): WorkerActivityState {
  if (isClosedTicket(worker) || worker.activity === "closed") return "closed";
  return worker.activity;
}

export const WORKER_ACTIVITY_LABELS = {
  running: "Running",
  idle: "Idle",
  closed: "Closed",
} as const satisfies Record<WorkerActivityState, LocaleKey>;

export function hasOpenWork(ticket: Pick<Ticket, "closedAt" | "activity">) {
  return !isClosedTicket(ticket) && ticket.activity === "running";
}

export function activeBoardWork(tickets: readonly Ticket[], waiting: ReadonlySet<TicketId>) {
  const active = tickets.filter((ticket) => hasOpenWork(ticket) && !waiting.has(ticket.id));
  if (!active.length) return undefined;
  const ticket = active.reduce((latest, item) =>
    item.updatedAt > latest.updatedAt ? item : latest,
  );
  return {
    count: active.length,
    selection: { id: ticket.id } satisfies BoardSelection,
    title: ticket.title,
    progress: ticket.lastWorker?.text ?? ticket.preview,
  };
}
