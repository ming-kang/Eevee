import type {
  TicketSummary as Ticket,
  TicketAcceptance,
  TicketId,
  TicketWorkerProgress,
  TodoId,
  WorkerId,
} from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";
import type { TimelineTarget } from "./project-events-core.ts";
import type { MessageFocus } from "./quote.ts";
import type { ReportTranscript } from "./ticket-results-core.ts";

export type TicketPanel = TimelineTarget | ReportTranscript;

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
  services?: true;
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

const ACTIVE_TICKET_STATUSES: ReadonlySet<Ticket["status"]> = new Set(["running", "stopping"]);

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

export function workerStatusLabel(worker: {
  status: Ticket["status"];
  phase?: TicketWorkerProgress["phase"];
}) {
  if (worker.status === "running" && worker.phase)
    return worker.phase === "queued" ? "queued" : "Waiting for Router";
  return TICKET_STATUS_LABELS[worker.status];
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
    selection: { id: ticket.id } satisfies BoardSelection,
    title: ticket.title,
    progress: workerProgressSummary(ticket.workerProgress),
  };
}
