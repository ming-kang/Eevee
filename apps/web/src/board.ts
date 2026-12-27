import {
  type BackgroundTaskId,
  isClosedTicket,
  type Ticket,
  type TicketId,
  type TicketSummary,
  type TicketWorker,
  ticketTitle,
  type WorkerId,
} from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";
import type { QuoteAnchor } from "./quote.ts";

export type BoardSelection = {
  id: TicketId;
  workerId?: WorkerId;
  entryId?: number;
  taskId?: BackgroundTaskId;
};

export const BOARD_SPLIT_REM = 44;

export const isSplitBoard = (width: number, rootFontSize: number) =>
  width >= BOARD_SPLIT_REM * rootFontSize;

export function defaultBoardSelection(
  tickets: readonly Pick<TicketSummary, "id" | "closedAt">[],
  kept: readonly (BoardSelection | undefined)[],
): BoardSelection | undefined {
  const known = kept.find((item) => item && tickets.some((ticket) => ticket.id === item.id));
  if (known) return known;
  const open = tickets.find((ticket) => !isClosedTicket(ticket));
  return open && { id: open.id };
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

export function ticketState(ticket: TicketSummary, waitingForUser = false): TicketState {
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

export type WorkerActivityState = TicketWorker["activity"] | "replied" | "failed";

export function workerActivityState(
  worker: Pick<TicketWorker, "closedAt" | "activity" | "reply" | "failure">,
): WorkerActivityState {
  if (isClosedTicket(worker) || worker.activity === "closed") return "closed";
  if (worker.failure) return "failed";
  if (worker.activity === "idle" && worker.reply) return "replied";
  return worker.activity;
}

export const WORKER_ACTIVITY_LABELS = {
  queued: "Queued",
  running: "Running",
  idle: "Idle",
  replied: "Replied",
  failed: "Failed",
  closed: "Closed",
} as const satisfies Record<WorkerActivityState, LocaleKey>;

export function hasOpenWork(ticket: Pick<TicketSummary, "closedAt" | "activity">) {
  return !isClosedTicket(ticket) && ticket.activity === "running";
}

export function activeBoardWork(tickets: readonly TicketSummary[], waiting: ReadonlySet<TicketId>) {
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

export function ticketBodyWithoutTitle(content: string, title?: string): string {
  const expected = (title ?? ticketTitle(content)).trim();
  if (!expected) return content;
  const lines = content.split(/\r?\n/);
  let start = 0;
  while (start < lines.length && lines[start]?.trim() === "") start += 1;
  const heading = start < lines.length ? /^#{1,6}\s+(.+)$/.exec(lines[start] ?? "") : null;
  if (heading?.[1]?.trim() !== expected) return content;
  let end = start + 1;
  while (end < lines.length && lines[end]?.trim() === "") end += 1;
  return lines.slice(end).join("\n");
}

export function ticketDetailView(
  summary: TicketSummary,
  detail: Ticket | undefined,
  waitingForUser: boolean,
) {
  const workers = detail?.workers ?? [];
  return {
    state: ticketState(summary, waitingForUser),
    closed: isClosedTicket(summary),
    workers,
    hasWork: workers.length > 0,
    body: detail ? ticketBodyWithoutTitle(detail.content) : "",
  };
}
