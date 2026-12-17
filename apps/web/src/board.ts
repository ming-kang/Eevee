import type { TicketSummary as Ticket, TicketWorkerProgress } from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";
import type { TimelineTarget } from "./project-events-core.ts";
import type { MessageFocus } from "./quote.ts";
import type { ReportTranscript } from "./ticket-results-core.ts";

export type TicketPanel = TimelineTarget | ReportTranscript;

export type BoardSelection = {
  kind: "ticket";
  id: string;
  section?: "requirements" | "reports" | "history" | "workers" | "timeline";
  resultFocus?: { run: number };
  delivery?: { revision: number; artifactId?: string };
  todoId?: string;
  messageFocus?: MessageFocus;
  panel?: TicketPanel;
  services?: true;
};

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

export function ticketLink(href: string): BoardSelection | undefined {
  const match = /^eevee:(tk-[a-z0-9]{8})(?:\/([1-9]\d*)(?:\/([0-9a-f]{16}))?)?$/.exec(href);
  if (!match?.[1]) return;
  const [, id, revision, artifactId] = match;
  if (
    revision &&
    (!Number.isSafeInteger(Number(revision)) || Number(revision) >= Number.MAX_SAFE_INTEGER)
  )
    return;
  return {
    kind: "ticket",
    id,
    ...(revision && {
      delivery: { revision: Number(revision), ...(artifactId && { artifactId }) },
    }),
  };
}

export function resolveBoardSelection(selection: BoardSelection, tickets: Ticket[]) {
  const ticket = tickets.find((item) => item.id === selection.id);
  return ticket && { ticket };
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
