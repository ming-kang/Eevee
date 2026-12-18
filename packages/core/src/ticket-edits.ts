import {
  progressSummary,
  type TicketEdit,
  type TicketEditedField,
  type TicketTodo,
  type TicketTodoInput,
  TodoId,
  ticketPreview,
} from "@eevee/protocol";
import {
  lastSerialCounter,
  nextSerialCounter,
  type StoredTicket,
  type StoredWorker,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { TicketEventDraft } from "./events.ts";

export function ticketTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed === "") throw new ProjectError("invalid_message", "Ticket title must not be empty.");
  return trimmed;
}

export function applyTodoList(
  current: readonly TicketTodo[],
  input: readonly TicketTodoInput[],
  lastTodo: unknown,
): { readonly todos: TicketTodo[]; readonly lastTodo: number } {
  const existing = new Map(current.map((todo) => [todo.id, todo]));
  const seen = new Set<TodoId>();
  let last = lastSerialCounter(lastTodo, "To-do");
  const todos = input.map((item): TicketTodo => {
    const text = item.text.trim();
    if (text === "") throw new ProjectError("invalid_message", "To-do text must not be empty.");
    if (item.id !== undefined) {
      const previous = existing.get(item.id);
      if (previous === undefined) {
        throw new ProjectError("invalid_message", `Unknown to-do ${item.id}.`);
      }
      if (seen.has(item.id)) {
        throw new ProjectError("invalid_message", `To-do ${item.id} is listed twice.`);
      }
      seen.add(item.id);
      return { id: item.id, text, done: item.done ?? previous.done };
    }
    last = nextSerialCounter(last, "To-do");
    const id = TodoId.from(last);
    if (existing.has(id)) {
      throw new ProjectError("invalid_action", `To-do ${id} already exists on this Ticket.`);
    }
    return { id, text, done: item.done ?? false };
  });
  return { todos, lastTodo: last };
}

function sameTodoSpec(before: readonly TicketTodo[], after: readonly TicketTodo[]): boolean {
  return (
    before.length === after.length &&
    after.every((todo, index) => todo.id === before[index]?.id && todo.text === before[index]?.text)
  );
}

function checked(todo: TicketTodo): TicketEventDraft {
  return {
    type: "todo.checked",
    data: { todoId: todo.id, text: todo.text, done: todo.done, by: "router" },
  };
}

function checkTodos(ticket: StoredTicket, input: TicketEdit): TicketEventDraft[] {
  const desired = new Map<TodoId, boolean>();
  for (const id of input.check ?? []) desired.set(id, true);
  for (const id of input.uncheck ?? []) {
    if (desired.get(id) === true)
      throw new ProjectError("invalid_message", `Cannot both check and uncheck ${id}.`);
    desired.set(id, false);
  }
  const events: TicketEventDraft[] = [];
  for (const [id, done] of desired) {
    const todo = ticket.todos.find((t) => t.id === id);
    if (!todo)
      throw new ProjectError(
        "invalid_message",
        `Unknown to-do ${id}. Known to-dos: ${ticket.todos.map((t) => t.id).join(", ") || "none"}.`,
      );
    if (todo.done === done) continue;
    todo.done = done;
    events.push(checked(todo));
  }
  return events;
}

export function setProgress(worker: StoredWorker, value: string): TicketEventDraft[] {
  const progress = value.trim() || undefined;
  if (worker.progress === progress) return [];
  if (progress) worker.progress = progress;
  else delete worker.progress;
  return [{ type: "progress.set", worker, data: { text: progressSummary(progress) ?? "" } }];
}

function editTodos(
  ticket: StoredTicket,
  input: TicketEdit,
  fields: TicketEditedField[],
): TicketEventDraft[] {
  if (input.todos === undefined) return checkTodos(ticket, input);
  if (input.check !== undefined || input.uncheck !== undefined)
    throw new ProjectError("invalid_message", "Use check/uncheck or replace todos, not both.");
  if (ticket.todos.length && input.expectedRevision === undefined)
    throw new ProjectError(
      "invalid_message",
      "Read the Ticket and supply expectedRevision to replace existing to-dos, or use check/uncheck with their IDs.",
    );
  const previous = ticket.todos;
  const { todos, lastTodo } = applyTodoList(previous, input.todos, ticket.lastTodo);
  const checksOnly = sameTodoSpec(previous, todos);
  const checks = checksOnly
    ? todos.filter((todo, index) => todo.done !== previous[index]?.done)
    : [];
  if (checksOnly && !checks.length) return [];
  if (!checksOnly) fields.push("todos");
  ticket.todos = todos;
  ticket.lastTodo = lastTodo;
  return checks.map(checked);
}

export function editTicket(ticket: StoredTicket, input: TicketEdit): TicketEventDraft[] {
  const fields: TicketEditedField[] = [];
  if (input.title !== undefined) {
    const title = ticketTitle(input.title);
    if (title !== ticket.title) {
      ticket.title = title;
      fields.push("title");
    }
  }
  if (input.body !== undefined && input.body !== ticket.body) {
    ticket.body = input.body;
    fields.push("body");
  }
  const events = editTodos(ticket, input, fields);
  if (input.profile !== undefined) {
    const profile = input.profile?.trim() || undefined;
    if (profile !== ticket.profile) {
      if (profile) ticket.profile = profile;
      else delete ticket.profile;
      fields.push("profile");
    }
  }
  const specChanged = fields.some((field) => field !== "profile");
  if (specChanged) ticket.specVersion++;
  if (fields.length)
    events.unshift({
      type: "ticket.edited",
      data: {
        fields,
        specVersion: ticket.specVersion,
        ...(fields.includes("title") && { title: ticket.title }),
        ...(fields.includes("todos") && { todos: ticket.todos.map((todo) => ({ ...todo })) }),
        ...(fields.includes("profile") && { profile: ticket.profile ?? null }),
        ...(fields.includes("body") && { preview: ticketPreview(ticket.body) ?? null }),
      },
    });
  return events;
}
