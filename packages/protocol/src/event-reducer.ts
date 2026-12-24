import {
  PROGRESS_CHARS,
  TICKET_PREVIEW_CHARS,
  type TicketSummary,
  type TicketWorkerProgress,
} from "./schemas/events.ts";
import type { ProjectChange, ProjectState } from "./schemas/project.ts";
import { repliedWorkers, stuckWorkers, type Ticket, type TicketWorker } from "./schemas/ticket.ts";

export const FAILED_TASK_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "timed_out",
  "interrupted",
]);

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

export function summarizeWorkerProgress(
  workers: readonly TicketWorker[],
): TicketWorkerProgress[] | undefined {
  const active = workers
    .filter((worker) => worker.status === "running" || worker.status === "stopping")
    .map((worker): TicketWorkerProgress => {
      const progress = progressSummary(worker.progress);
      return {
        workerId: worker.id,
        dispatchNo: worker.dispatchNo,
        title: worker.title,
        ...(worker.phase && { phase: worker.phase }),
        ...(progress === undefined ? {} : { progress }),
      };
    });
  if (active.length === 0) return undefined;
  return active.sort((a, b) => a.dispatchNo - b.dispatchNo);
}

export function summarizeTicket(ticket: Ticket): TicketSummary {
  const preview = ticketPreview(ticket.body);
  const workerProgress = summarizeWorkerProgress(ticket.workers);
  const stuck = stuckWorkers(ticket).at(-1);
  const replied = repliedWorkers(ticket);
  const pending = replied.findLast(({ status }) => status === "review");
  const reply = pending ?? replied.at(-1);
  return {
    id: ticket.id,
    specVersion: ticket.specVersion,
    title: ticket.title,
    status: ticket.status,
    ...(ticket.aside && { aside: ticket.aside }),
    ...(ticket.acceptance && { acceptance: ticket.acceptance }),
    ...(ticket.profile === undefined ? {} : { profile: ticket.profile }),
    ...(workerProgress === undefined ? {} : { workerProgress }),
    ...(preview === undefined ? {} : { preview }),
    todos: ticket.todos.map((todo) => ({ ...todo })),
    ...(stuck && {
      stuck: {
        workerId: stuck.id,
        title: stuck.title,
        ...(stuck.failure
          ? { failure: { ...stuck.failure } }
          : stuck.replySummary && { reason: stuck.replySummary }),
      },
    }),
    ...(reply && {
      reply: {
        workerId: reply.id,
        title: reply.title,
        ...(reply.replySummary && { text: reply.replySummary }),
        ...(!pending && { saved: true as const }),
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
