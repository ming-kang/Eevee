import {
  type BackgroundTaskId,
  isClosedTicket,
  type TicketSummary as Ticket,
  type TicketId,
  type TicketWorker,
  ticketTitle,
  type WorkerId,
} from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";
import type { QuoteAnchor } from "./quote.ts";

export const TICKET_TABS = {
  overview: "Overview",
  workers: "Workers",
} as const satisfies Record<string, LocaleKey>;

export type TicketTab = keyof typeof TICKET_TABS;

export type BoardSelection = {
  id: TicketId;
  tab?: "workers";
  workerId?: WorkerId;
  entryId?: number;
  taskId?: BackgroundTaskId;
};

export const BOARD_SPLIT_REM = 44;

export const isSplitBoard = (width: number, rootFontSize: number) =>
  width >= BOARD_SPLIT_REM * rootFontSize;

export function defaultBoardSelection(
  tickets: readonly Pick<Ticket, "id" | "closedAt">[],
  kept: readonly (BoardSelection | undefined)[],
): BoardSelection | undefined {
  const known = kept.find((item) => item && tickets.some((ticket) => ticket.id === item.id));
  if (known) return known;
  const open = tickets.find((ticket) => !isClosedTicket(ticket));
  return open && { id: open.id };
}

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

export type WorkerActivityState = "queued" | "running" | "idle" | "closed";

export function workerActivityState(
  worker: Pick<TicketWorker, "closedAt" | "activity">,
): WorkerActivityState {
  if (isClosedTicket(worker) || worker.activity === "closed") return "closed";
  if (worker.activity === "queued" || worker.activity === "running") return worker.activity;
  return "idle";
}

export const WORKER_ACTIVITY_LABELS = {
  queued: "Queued",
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
