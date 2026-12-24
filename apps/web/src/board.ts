import type {
  TicketSummary as Ticket,
  TicketAcceptance,
  TicketId,
  TicketWorker,
  TicketWorkerProgress,
  TodoId,
  WorkerId,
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

export const ACTIVE_TICKET_STATUSES: ReadonlySet<Ticket["status"]> = new Set([
  "running",
  "stopping",
  "review",
]);

export function ticketAnchor(
  { id, title, specVersion }: Pick<Ticket, "id" | "title" | "specVersion">,
  todoId?: TodoId,
): QuoteAnchor {
  return { kind: "ticket", ticketId: id, title, specVersion, ...(todoId && { todoId }) };
}

export type TicketPhase = NonNullable<TicketWorkerProgress["phase"]> | "saved";

export function idlePhase({
  status,
  workerProgress,
  reply,
}: Pick<Ticket, "status" | "workerProgress" | "reply">): TicketPhase | undefined {
  if (status === "review") return reply?.saved && "saved";
  if (status !== "running" || !workerProgress?.every(({ phase }) => phase)) return undefined;
  return workerProgress.find(({ phase }) => phase === "waiting")?.phase ?? workerProgress[0]?.phase;
}

export const TICKET_STATUS_LABELS = {
  draft: "Draft",
  running: "Running",
  stopping: "Stopping",
  review: "Router review",
  blocked: "Blocked",
  stopped: "Stopped",
  failed: "Failed",
  done: "Done",
} as const satisfies Record<Ticket["status"], LocaleKey>;

const WORKER_STATUS_LABELS = {
  running: "Running",
  stopping: "Stopping",
  review: "Waiting for feedback",
  blocked: "Waiting for feedback",
  reported: "Report saved",
  failed: "Failed",
  stopped: "Stopped",
} as const satisfies Record<TicketWorker["status"], LocaleKey>;

export function ticketStatusLabel({
  status,
  phase,
}: {
  status: Ticket["status"];
  phase?: TicketPhase;
}) {
  if (status === "review" && phase === "saved") return "Awaiting acceptance";
  if (status === "running" && phase) return phase === "queued" ? "Queued" : "Waiting for Router";
  return TICKET_STATUS_LABELS[status];
}

export function workerStatusLabel(worker: {
  status: TicketWorker["status"];
  phase?: TicketWorkerProgress["phase"];
}) {
  if (worker.status === "running" && worker.phase)
    return worker.phase === "queued" ? "Queued" : "Waiting for Router";
  return WORKER_STATUS_LABELS[worker.status];
}

export function workerProgressSummary(
  workers: readonly TicketWorkerProgress[] | undefined,
): string | undefined {
  if (!workers?.length) return undefined;
  const chosen = workers.find((worker) => worker.progress?.trim()) ?? workers[0];
  return chosen?.progress?.trim() || chosen?.title.trim() || undefined;
}

export function activeBoardWork(tickets: readonly Ticket[], waiting: ReadonlySet<TicketId>) {
  const active = tickets.filter(
    ({ id, status }) => ACTIVE_TICKET_STATUSES.has(status) && !waiting.has(id),
  );
  if (!active.length) return undefined;
  const reviewing = ({ status }: Ticket) => Number(status === "review");
  const ticket = active.reduce((latest, item) =>
    (reviewing(latest) - reviewing(item) || item.updatedAt - latest.updatedAt) > 0 ? item : latest,
  );
  return {
    count: active.length,
    selection: { id: ticket.id } satisfies BoardSelection,
    title: ticket.title,
    progress: workerProgressSummary(ticket.workerProgress),
  };
}
