import type {
  TicketSummary as Ticket,
  TicketAcceptance,
  TicketId,
  TicketWorkerProgress,
  TodoId,
  WorkerId,
  WorkerStatus,
} from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";
import type { TimelineTarget } from "./project-events-core.ts";
import type { MessageFocus, QuoteAnchor } from "./quote.ts";

export type TicketPanel = TimelineTarget;

export const TICKET_TABS = {
  overview: "Overview",
  workers: "Workers and reports",
  timeline: "Timeline",
} as const satisfies Record<string, LocaleKey>;

export type TicketTab = keyof typeof TICKET_TABS;

export type BoardSelection = {
  id: TicketId;
  section?: Exclude<TicketTab, "overview">;
  resultFocus?: { workerId: WorkerId; view: "report" | "result" };
  delivery?: { revision: number; item?: number };
  todoId?: TodoId;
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

export function deliveryItems(record: TicketAcceptance) {
  return (
    record.artifacts?.map((artifact, index) => ({
      artifact,
      revision: record.revision,
      item: index + 1,
    })) ?? []
  );
}

export function ticketAnchor(
  { id, title, specVersion }: Pick<Ticket, "id" | "title" | "specVersion">,
  todoId?: TodoId,
): QuoteAnchor {
  return { kind: "ticket", ticketId: id, title, specVersion, ...(todoId && { todoId }) };
}

export type TicketState = Ticket["status"] | WorkerStatus | "question";

export function ticketState(
  { status, activity, workerProgress }: Pick<Ticket, "status" | "activity" | "workerProgress">,
  waitingForUser = false,
): TicketState {
  if (waitingForUser) return "question";
  if (activity === "stopping") return activity;
  if (status !== "open" || !activity) return status;
  const statuses = workerProgress?.map((worker) => worker.status);
  if (activity !== "running" || !statuses?.length || statuses.includes("running")) return activity;
  return statuses.includes("waiting") ? "waiting" : "queued";
}

export const TICKET_STATE_LABELS = {
  question: "Waiting for you",
  open: "To do",
  queued: "Queued",
  waiting: "Waiting for Router",
  running: "Running",
  stopping: "Stopping",
  replied: "Router review",
  failed: "Failed",
  reported: "Awaiting acceptance",
  blocked: "Blocked",
  stopped: "Stopped",
  done: "Done",
} as const satisfies Record<TicketState, LocaleKey>;

export function hasOpenWork({ status, activity }: Pick<Ticket, "status" | "activity">) {
  return status === "open" && activity !== undefined;
}

export const WORKER_STATUS_LABELS = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting for Router",
  stopping: "Stopping",
  replied: "Waiting for feedback",
  reported: "Report saved",
  failed: "Failed",
  stopped: "Stopped",
} as const satisfies Record<WorkerStatus, LocaleKey>;

export function workerProgressSummary(
  workers: readonly TicketWorkerProgress[] | undefined,
): string | undefined {
  if (!workers?.length) return undefined;
  const chosen = workers.find((worker) => worker.progress?.trim()) ?? workers[0];
  return chosen?.progress?.trim() || chosen?.title.trim() || undefined;
}

export function activeBoardWork(tickets: readonly Ticket[], waiting: ReadonlySet<TicketId>) {
  const active = tickets.filter((ticket) => hasOpenWork(ticket) && !waiting.has(ticket.id));
  if (!active.length) return undefined;
  const running = ({ workerProgress }: Ticket) => Number(!!workerProgress?.length);
  const ticket = active.reduce((latest, item) =>
    (running(item) - running(latest) || item.updatedAt - latest.updatedAt) > 0 ? item : latest,
  );
  return {
    count: active.length,
    selection: { id: ticket.id } satisfies BoardSelection,
    title: ticket.title,
    progress: workerProgressSummary(ticket.workerProgress),
  };
}
