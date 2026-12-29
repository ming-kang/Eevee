import type { RunFailureSummary } from "./schemas/common.ts";
import { TICKET_PREVIEW_CHARS, type TicketSummary } from "./schemas/events.ts";
import {
  isClosedTicket,
  TICKET_TITLE_CHARS,
  type Ticket,
  type TicketWorker,
} from "./schemas/ticket.ts";
import {
  clipCodePoints,
  parseTicketMarkdown,
  parseTicketMarkdownWithSource,
} from "./ticket-markdown.ts";

export const FAILED_TASK_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "timed_out",
  "interrupted",
]);

const SUMMARY_TEXT_CHARS = 500;

export function clipText(text: string, limit: number): string {
  return clipCodePoints(text, limit);
}

export function ticketPreview(content: string): string | undefined {
  const { preview } = parseTicketMarkdown(content);
  return preview === undefined ? undefined : clipText(preview, TICKET_PREVIEW_CHARS).trimEnd();
}

export function replySummary({ reply }: Pick<TicketWorker, "reply">): string | undefined {
  return reply?.summary;
}

function clipFailure({ reason, detail }: RunFailureSummary): RunFailureSummary {
  return {
    reason: clipText(reason, SUMMARY_TEXT_CHARS),
    ...(detail && { detail: clipText(detail, SUMMARY_TEXT_CHARS) }),
  };
}

function lastWorkerSummary(worker: TicketWorker | undefined): TicketSummary["lastWorker"] {
  if (!worker) return undefined;
  const text = replySummary(worker);
  return {
    workerId: worker.id,
    title: worker.title,
    ...(worker.failure && { failure: clipFailure(worker.failure) }),
    ...(text && { text: clipText(text, SUMMARY_TEXT_CHARS) }),
  };
}

export type TicketSummaryContext = {
  readonly activity?: "running" | "idle";
  readonly lastWorker?: TicketWorker;
  readonly source?: { readonly content: string };
};

export function summarizeTicket(ticket: Ticket, context?: TicketSummaryContext): TicketSummary {
  const closed = isClosedTicket(ticket);
  const openWorkers = closed
    ? []
    : ticket.workers.filter((worker) => worker.closedAt === undefined);
  const runningWorkerCount = openWorkers.filter((worker) => worker.activity === "running").length;
  const activity = closed
    ? undefined
    : (context?.activity ??
      (runningWorkerCount > 0 || openWorkers.some((worker) => worker.activity === "queued")
        ? "running"
        : openWorkers.length
          ? "idle"
          : undefined));
  const byRecent = [...ticket.workers].sort((a, b) => b.startedAt - a.startedAt);
  const last =
    context?.lastWorker ??
    byRecent.find((worker) => worker.reply !== undefined || worker.failure !== undefined);
  const parsed = context?.source
    ? parseTicketMarkdownWithSource(ticket.content, context.source)
    : parseTicketMarkdown(ticket.content);
  const preview =
    parsed.preview === undefined
      ? undefined
      : clipText(parsed.preview, TICKET_PREVIEW_CHARS).trimEnd();
  const lastWorker = lastWorkerSummary(last);
  return {
    id: ticket.id,
    title: clipText(parsed.title, TICKET_TITLE_CHARS) || "Untitled",
    revision: ticket.revision,
    contentUpdatedAt: ticket.contentUpdatedAt,
    ...(ticket.closedAt === undefined ? {} : { closedAt: ticket.closedAt }),
    ...(activity === undefined ? {} : { activity }),
    ...(runningWorkerCount > 0 && { runningWorkerCount }),
    ...(preview === undefined ? {} : { preview }),
    todoProgress: { ...parsed.todoProgress },
    ...(lastWorker && { lastWorker }),
    activeTasks: ticket.activeTasks,
    failedTasks: ticket.failedTasks,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
  };
}
