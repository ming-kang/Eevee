import { firstHttpUrl, plainText } from "./markdown-text.ts";
import type { RunFailureSummary } from "./schemas/common.ts";
import {
  PROGRESS_CHARS,
  TICKET_PREVIEW_CHARS,
  type TicketSummary,
  type TicketWorkerProgress,
} from "./schemas/events.ts";
import type { ProjectChange, ProjectState } from "./schemas/project.ts";
import {
  currentAcceptance,
  failedWorkers,
  hasActiveRun,
  repliedWorkers,
  type Ticket,
  type TicketAcceptance,
  type TicketActivity,
  type TicketWorker,
  ticketActivity,
} from "./schemas/ticket.ts";

export const FAILED_TASK_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "timed_out",
  "interrupted",
]);

const SUMMARY_TEXT_CHARS = 500;

export function clipText(text: string, limit: number): string {
  return text.length > limit ? text.slice(0, limit) : text;
}

export function ticketPreview(body: string): string | undefined {
  const text = clipText(body.trim(), TICKET_PREVIEW_CHARS);
  return text === "" ? undefined : text;
}

export function progressSummary(progress: string | undefined): string | undefined {
  if (progress === undefined) return undefined;
  const text = clipText(progress, PROGRESS_CHARS);
  return text === "" ? undefined : text;
}

export function replySummary({ reply }: Pick<TicketWorker, "reply">): string | undefined {
  const { description, summary } = reply ?? {};
  return description === undefined ? summary : plainText(description) || description;
}

export function summarizeWorkerProgress(workers: readonly TicketWorker[]): TicketWorkerProgress[] {
  return workers.filter(hasActiveRun).map(({ id, title, status, progress }) => {
    const text = progressSummary(progress);
    return { workerId: id, title, status, ...(text !== undefined && { progress: text }) };
  });
}

function lastWorker(ticket: Ticket, activity: TicketActivity | undefined) {
  if (activity === "failed") return failedWorkers(ticket).at(-1);
  if (activity !== "replied" && activity !== "reported") return;
  const replied = repliedWorkers(ticket);
  return replied.findLast((worker) => worker.status === "replied") ?? replied.at(-1);
}

function clipFailure({ reason, detail }: RunFailureSummary): RunFailureSummary {
  return {
    reason: clipText(reason, SUMMARY_TEXT_CHARS),
    ...(detail && { detail: clipText(detail, SUMMARY_TEXT_CHARS) }),
  };
}

function summarizeAcceptance({ at, conclusion = "", artifacts = [] }: TicketAcceptance) {
  const titles = artifacts.map(({ title }) => title).join(" · ");
  const text = plainText(conclusion) || clipText(titles, SUMMARY_TEXT_CHARS);
  const href = firstHttpUrl(conclusion) ?? artifacts.find((item) => item.href)?.href;
  return { at, ...(text && { text }), ...(href && { href }) };
}

export function summarizeTicket(ticket: Ticket): TicketSummary {
  const preview = ticketPreview(ticket.body);
  const workerProgress = summarizeWorkerProgress(ticket.workers);
  const activity = ticketActivity(ticket);
  const last = lastWorker(ticket, activity);
  const text = last && replySummary(last);
  const acceptance = currentAcceptance(ticket);
  return {
    id: ticket.id,
    specVersion: ticket.specVersion,
    title: ticket.title,
    status: ticket.status,
    ...(ticket.blockedReason && { blockedReason: ticket.blockedReason }),
    ...(ticket.aside && { aside: ticket.aside }),
    ...(activity && { activity }),
    ...(acceptance && { accepted: summarizeAcceptance(acceptance) }),
    ...(ticket.profile === undefined ? {} : { profile: ticket.profile }),
    ...(workerProgress.length && { workerProgress }),
    ...(preview === undefined ? {} : { preview }),
    todos: ticket.todos.map((todo) => ({ ...todo })),
    ...(last && {
      lastWorker: {
        workerId: last.id,
        title: last.title,
        ...(last.failure && { failure: clipFailure(last.failure) }),
        ...(text && { text }),
      },
    }),
    activeTasks: ticket.activeTasks,
    failedTasks: ticket.failedTasks,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    revision: ticket.revision,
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
