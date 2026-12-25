import { plainText } from "./markdown-text.ts";
import type { RunFailureSummary } from "./schemas/common.ts";
import { TICKET_PREVIEW_CHARS, type TicketSummary } from "./schemas/events.ts";
import type { ProjectChange, ProjectState } from "./schemas/project.ts";
import {
  isClosedTicket,
  type Ticket,
  type TicketWorker,
  ticketTitle,
  ticketTodoProgress,
} from "./schemas/ticket.ts";

export const FAILED_TASK_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "timed_out",
  "interrupted",
]);

const SUMMARY_TEXT_CHARS = 500;

export function clipText(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit).join("") : text;
}

export function ticketPreview(content: string): string | undefined {
  const text = clipText(plainText(content), TICKET_PREVIEW_CHARS);
  return text === "" ? undefined : text;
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
};

export function summarizeTicket(ticket: Ticket, context?: TicketSummaryContext): TicketSummary {
  const closed = isClosedTicket(ticket);
  const openWorkers = ticket.workers.filter((worker) => worker.closedAt === undefined);
  const activity = closed
    ? undefined
    : (context?.activity ??
      (openWorkers.some((worker) => worker.activity === "running" || worker.activity === "queued")
        ? "running"
        : openWorkers.length
          ? "idle"
          : undefined));
  const byRecent = [...ticket.workers].sort((a, b) => b.startedAt - a.startedAt);
  const last =
    context?.lastWorker ??
    byRecent.find((worker) => worker.reply !== undefined || worker.failure !== undefined);
  const preview = ticketPreview(ticket.content);
  const lastWorker = lastWorkerSummary(last);
  return {
    id: ticket.id,
    title: ticketTitle(ticket.content) || "Untitled",
    ...(ticket.closedAt === undefined ? {} : { closedAt: ticket.closedAt }),
    ...(activity === undefined ? {} : { activity }),
    ...(ticket.profile === undefined ? {} : { profile: ticket.profile }),
    ...(preview === undefined ? {} : { preview }),
    todoProgress: ticketTodoProgress(ticket.content),
    ...(lastWorker && { lastWorker }),
    activeTasks: ticket.activeTasks,
    failedTasks: ticket.failedTasks,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
  };
}

function mergeRows<T>(
  rows: T[],
  changed: T[],
  key: (row: T) => string,
  removed: string[] = [],
): T[] {
  if (!changed.length && !removed.length) return rows;
  const index = new Map(rows.map((row) => [key(row), row]));
  for (const id of removed) index.delete(id);
  for (const row of changed) index.set(key(row), row);
  return [...index.values()];
}

export function applyProjectChange(state: ProjectState, change: ProjectChange): ProjectState {
  if (state.seq !== change.previousSeq || change.seq <= change.previousSeq) {
    throw new Error("Project change does not follow the current view");
  }
  return {
    ...state,
    ...(change.counts && { counts: change.counts }),
    seq: change.seq,
    router: change.router ?? state.router,
    tickets: mergeRows(state.tickets, change.tickets, (t) => t.id, change.removedTicketIds),
    questions: mergeRows(state.questions, change.questions, (q) => q.id),
  };
}
