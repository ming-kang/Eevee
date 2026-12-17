import {
  type EeveeEvent,
  PROGRESS_CHARS,
  TICKET_PREVIEW_CHARS,
  type TicketSummary,
  type TicketWorkerProgress,
} from "./schemas/events.ts";
import type { ProjectState } from "./schemas/project.ts";
import type { RouterQuestion } from "./schemas/question.ts";
import type { Ticket, TicketWorker } from "./schemas/ticket.ts";
import type { TodaySummary } from "./schemas/today.ts";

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

function sortWorkerProgress(entries: readonly TicketWorkerProgress[]): TicketWorkerProgress[] {
  return [...entries].sort((a, b) => a.conversationId - b.conversationId || a.run - b.run);
}

export function summarizeWorkerProgress(
  workers: readonly TicketWorker[],
): TicketWorkerProgress[] | undefined {
  const active = workers
    .filter((worker) => worker.status === "running" || worker.status === "stopping")
    .map((worker): TicketWorkerProgress => {
      const progress = progressSummary(worker.progress);
      return {
        conversationId: worker.conversationId,
        run: worker.n,
        title: worker.title,
        ...(worker.phase && { phase: worker.phase }),
        ...(progress === undefined ? {} : { progress }),
      };
    });
  if (active.length === 0) return undefined;
  return sortWorkerProgress(active);
}

export function summarizeTicket(ticket: Ticket, last?: EeveeEvent): TicketSummary {
  const preview = ticketPreview(ticket.body);
  const workerProgress = summarizeWorkerProgress(ticket.workers);
  const latest = ticket.workers.at(-1);
  return {
    id: ticket.id,
    specVersion: ticket.specVersion,
    title: ticket.title,
    status: ticket.status,
    ...(ticket.acceptance && { acceptance: ticket.acceptance }),
    ...(ticket.profile === undefined ? {} : { profile: ticket.profile }),
    ...(workerProgress === undefined ? {} : { workerProgress }),
    ...(preview === undefined ? {} : { preview }),
    todos: ticket.todos.map((todo) => ({ ...todo })),
    ...(latest && {
      run: { n: latest.n, ...(latest.failure && { failure: { ...latest.failure } }) },
    }),
    activeTasks: ticket.activeTasks,
    failedTasks: ticket.failedTasks,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    revision: ticket.revision,
    ...(last === undefined ? {} : { last }),
  };
}

function compareDatesDesc(a: TodaySummary, b: TodaySummary): number {
  return a.date < b.date ? 1 : a.date > b.date ? -1 : 0;
}

function upsertQuestion(
  questions: readonly RouterQuestion[],
  item: RouterQuestion,
): RouterQuestion[] {
  const index = questions.findIndex((existing) => existing.id === item.id);
  if (index === -1) return [...questions, item];
  return questions.map((existing, at) => (at === index ? item : existing));
}

function withoutKey<T extends object, K extends keyof T>(value: T, key: K): T {
  const { [key]: _removed, ...rest } = value;
  return rest as T;
}

function removeWorkerProgress(ticket: TicketSummary, event: EeveeEvent): TicketSummary {
  if (!ticket.workerProgress) return ticket;
  if (event.run === undefined) return withoutKey(ticket, "workerProgress");
  const remaining = ticket.workerProgress.filter(
    (entry) =>
      entry.run !== event.run ||
      (event.conversationId !== undefined && entry.conversationId !== event.conversationId),
  );
  return remaining.length
    ? { ...ticket, workerProgress: remaining }
    : withoutKey(ticket, "workerProgress");
}

function applyTicketEvent(ticket: TicketSummary, event: EeveeEvent): TicketSummary {
  let next: TicketSummary = ticket;
  switch (event.type) {
    case "ticket.edited": {
      const { data } = event;
      next = { ...next, specVersion: data.specVersion };
      if (data.title !== undefined) next = { ...next, title: data.title };
      if (data.todos !== undefined) next = { ...next, todos: data.todos.map((t) => ({ ...t })) };
      if (data.profile !== undefined) {
        next =
          data.profile === null ? withoutKey(next, "profile") : { ...next, profile: data.profile };
      }
      if (data.preview !== undefined) {
        next =
          data.preview === null ? withoutKey(next, "preview") : { ...next, preview: data.preview };
      }
      break;
    }
    case "ticket.status": {
      const { run, conversationId, data } = event;
      if (data.workerTitle !== undefined && run !== undefined && run <= (ticket.run?.n ?? 0)) break;
      next = {
        ...withoutKey(next, "acceptance"),
        status: data.to,
        ...(data.acceptance && { acceptance: data.acceptance }),
      };
      if (data.to === "running" && run !== undefined && run > (ticket.run?.n ?? 0)) {
        next = { ...next, run: { n: run } };
        if (conversationId !== undefined && data.workerTitle !== undefined) {
          const others = (ticket.workerProgress ?? []).filter(
            (entry) => entry.conversationId !== conversationId,
          );
          next.workerProgress = sortWorkerProgress([
            ...others,
            { conversationId, run, title: data.workerTitle, phase: "queued" },
          ]);
        }
      } else if (data.to !== "running" && data.to !== "stopping") {
        next = removeWorkerProgress(next, event);
      }
      break;
    }
    case "ticket.seen":
      next = { ...next, failedTasks: 0 };
      break;
    case "run.started":
    case "run.queued":
    case "run.waiting":
    case "run.steered": {
      if (!ticket.workerProgress) break;
      next = {
        ...next,
        workerProgress: ticket.workerProgress.map((entry) => {
          if (entry.run !== event.run || entry.conversationId !== event.conversationId)
            return entry;
          if (event.type === "run.queued") return { ...entry, phase: "queued" };
          if (event.type === "run.waiting") return { ...entry, phase: "waiting" };
          if (event.type === "run.steered" && entry.phase !== "waiting") return entry;
          return withoutKey(entry, "phase");
        }),
      };
      break;
    }
    case "progress.set": {
      if (!next.workerProgress) break;
      const progress = progressSummary(event.data.text);
      next = {
        ...next,
        workerProgress: next.workerProgress.map((entry) => {
          if (entry.run !== event.run || entry.conversationId !== event.conversationId)
            return entry;
          return progress === undefined ? withoutKey(entry, "progress") : { ...entry, progress };
        }),
      };
      break;
    }
    case "todo.checked":
      next = {
        ...next,
        todos: next.todos.map((todo) =>
          todo.id === event.data.todoId ? { ...todo, done: event.data.done } : todo,
        ),
      };
      break;
    case "task.started":
      if (event.data.owner === "ticket") next = { ...next, activeTasks: next.activeTasks + 1 };
      break;
    case "task.ended":
      if (event.data.owner === "ticket") {
        next = {
          ...next,
          activeTasks: Math.max(0, next.activeTasks - 1),
          failedTasks: next.failedTasks + (FAILED_TASK_STATUSES.has(event.data.status) ? 1 : 0),
        };
      }
      break;
    case "run.ended": {
      if (event.data.outcome === "failed" && next.run?.n === event.run) {
        next = {
          ...next,
          run: {
            n: next.run?.n ?? event.run ?? 1,
            failure: {
              reason: event.data.reason ?? "failed",
              ...(event.data.detail === undefined ? {} : { detail: event.data.detail }),
            },
          },
        };
      }
      if (event.run !== undefined) next = removeWorkerProgress(next, event);
      break;
    }
    default:
      break;
  }
  if (event.rev !== undefined) next = { ...next, revision: event.rev, updatedAt: event.at };
  return { ...next, last: event };
}

export function applyEvent(state: ProjectState, event: EeveeEvent): ProjectState {
  let next: ProjectState = { ...state, seq: event.seq };
  switch (event.type) {
    case "ticket.created": {
      const id = event.ticketId;
      if (id === undefined || next.tickets.some((ticket) => ticket.id === id)) break;
      const ticket: TicketSummary = {
        id,
        title: event.data.title,
        specVersion: event.data.specVersion,
        status: "draft",
        ...(event.data.profile === undefined ? {} : { profile: event.data.profile }),
        ...(event.data.preview === undefined ? {} : { preview: event.data.preview }),
        todos: event.data.todos.map((todo) => ({ ...todo })),
        activeTasks: 0,
        failedTasks: 0,
        createdAt: event.at,
        updatedAt: event.at,
        revision: event.rev ?? 1,
        last: event,
      };
      return { ...next, tickets: [...next.tickets, ticket] };
    }
    case "ticket.deleted":
      return {
        ...next,
        tickets: next.tickets.filter((ticket) => ticket.id !== event.data.ticketId),
      };
    case "question.created":
    case "question.resolved":
      next = { ...next, questions: upsertQuestion(next.questions, event.data.item) };
      break;
    case "today.changed": {
      const summary: TodaySummary = {
        date: event.data.date,
        revision: event.data.revision,
        nodeCount: event.data.nodeCount,
        openTodos: event.data.openTodos,
        updatedAt: event.data.updatedAt,
      };
      const others = next.today.filter((page) => page.date !== summary.date);
      next = { ...next, today: [...others, summary].sort(compareDatesDesc) };
      break;
    }
    default:
      break;
  }
  const ticketId = event.ticketId;
  if (ticketId === undefined) return next;
  const index = next.tickets.findIndex((ticket) => ticket.id === ticketId);
  const ticket = next.tickets[index];
  if (ticket === undefined) return next;
  const updated = applyTicketEvent(ticket, event);
  return { ...next, tickets: next.tickets.map((item, at) => (at === index ? updated : item)) };
}

export function stateWithoutRouter(state: ProjectState): Omit<ProjectState, "router"> {
  const { router: _router, ...rest } = state;
  return rest;
}
