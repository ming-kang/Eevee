import {
  type EeveeEvent,
  PROGRESS_CHARS,
  TICKET_PREVIEW_CHARS,
  type TicketSummary,
} from "./schemas/events.ts";
import type { InboxItem } from "./schemas/inbox.ts";
import type { ProjectState } from "./schemas/project.ts";
import type { Ticket } from "./schemas/ticket.ts";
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

export function summarizeTicket(ticket: Ticket, last?: EeveeEvent): TicketSummary {
  const progress = progressSummary(ticket.progress);
  const preview = ticketPreview(ticket.body);
  return {
    id: ticket.id,
    specVersion: ticket.specVersion,
    title: ticket.title,
    status: ticket.status,
    ...(ticket.acceptance && { acceptance: ticket.acceptance }),
    ...(ticket.profile === undefined ? {} : { profile: ticket.profile }),
    ...(progress === undefined ? {} : { progress }),
    ...(preview === undefined ? {} : { preview }),
    todos: ticket.todos.map((todo) => ({ ...todo })),
    ...(ticket.run === undefined
      ? {}
      : {
          run: {
            n: ticket.run.n,
            ...(ticket.run.failure === undefined ? {} : { failure: { ...ticket.run.failure } }),
          },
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

function upsertInbox(inbox: readonly InboxItem[], item: InboxItem): InboxItem[] {
  const index = inbox.findIndex((existing) => existing.id === item.id);
  if (index === -1) return [...inbox, item];
  return inbox.map((existing, at) => (at === index ? item : existing));
}

function withoutKey<T extends object, K extends keyof T>(value: T, key: K): T {
  const { [key]: _removed, ...rest } = value;
  return rest as T;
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
      next = {
        ...withoutKey(next, "acceptance"),
        status: event.data.to,
        ...(event.data.acceptance && { acceptance: event.data.acceptance }),
      };
      if (
        event.data.to === "running" &&
        event.run !== undefined &&
        event.run > (next.run?.n ?? 0)
      ) {
        next = { ...next, run: { n: event.run } };
      }
      break;
    }
    case "ticket.seen":
      next = { ...next, failedTasks: 0 };
      break;
    case "progress.set": {
      if (event.conversationId !== undefined) break;
      const progress = progressSummary(event.data.text);
      next = progress === undefined ? withoutKey(next, "progress") : { ...next, progress };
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
    case "run.ended":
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
      break;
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
    case "inbox.created":
    case "inbox.resolved":
      next = { ...next, inbox: upsertInbox(next.inbox, event.data.item) };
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
