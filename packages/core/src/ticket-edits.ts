import { LiveDoc, type Tx } from "@earendil-works/pi-durable";
import {
  isClosedTicket,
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
  WorkerRunDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { refreshQueuedReplySpecs } from "./notice.ts";
import type { TicketRevisionEvent } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";

export function ticketTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed === "") throw new ProjectError("invalid_request", "Ticket title must not be empty.");
  return trimmed;
}

export function applyTodos(
  current: readonly TicketTodo[],
  input: readonly TicketTodoInput[],
  lastTodo: unknown,
): { readonly todos: TicketTodo[]; readonly lastTodo: number } {
  const todos = current.map((todo) => ({ ...todo }));
  const seen = new Set<TodoId>();
  let last = lastSerialCounter(lastTodo, "To-do");
  for (const { id, done, remove, ...item } of input) {
    const text = item.text?.trim();
    if (text === "") throw new ProjectError("invalid_request", "To-do text must not be empty.");
    if (id === undefined) {
      if (text === undefined || remove)
        throw new ProjectError("invalid_request", "Add a to-do with text, or give its id.");
      last = nextSerialCounter(last, "To-do");
      const added = TodoId.from(last);
      if (todos.some((todo) => todo.id === added))
        throw new ProjectError("internal_error", `To-do ${added} already exists on this Ticket.`);
      todos.push({ id: added, text, done: done ?? false });
      continue;
    }
    if (seen.has(id)) throw new ProjectError("invalid_request", `To-do ${id} is listed twice.`);
    seen.add(id);
    const at = todos.findIndex((todo) => todo.id === id);
    const todo = todos[at];
    if (!todo)
      throw new ProjectError(
        "invalid_request",
        `Unknown to-do ${id}. Known to-dos: ${current.map((known) => known.id).join(", ") || "none"}.`,
      );
    if (remove) {
      todos.splice(at, 1);
      continue;
    }
    if (text === undefined && done === undefined)
      throw new ProjectError("invalid_request", `Give ${id} done, text or remove.`);
    if (text !== undefined) todo.text = text;
    if (done !== undefined) todo.done = done;
  }
  return { todos, lastTodo: last };
}

function sameTodoSpec(before: readonly TicketTodo[], after: readonly TicketTodo[]): boolean {
  return (
    before.length === after.length &&
    after.every((todo, index) => todo.id === before[index]?.id && todo.text === before[index]?.text)
  );
}

function checked(todo: TicketTodo): TicketRevisionEvent {
  return {
    type: "todo.checked",
    data: { todoId: todo.id, text: todo.text, done: todo.done, by: "router" },
  };
}

export function setProgress(worker: StoredWorker, value: string): TicketRevisionEvent[] {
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
): TicketRevisionEvent[] {
  if (input.todos === undefined) return [];
  const previous = ticket.todos;
  const { todos, lastTodo } = applyTodos(previous, input.todos, ticket.lastTodo);
  ticket.todos = todos;
  ticket.lastTodo = lastTodo;
  if (!sameTodoSpec(previous, todos)) {
    fields.push("todos");
    return [];
  }
  return todos.filter((todo, index) => todo.done !== previous[index]?.done).map(checked);
}

async function queueSpecChangesInTx(tx: Tx, ticket: StoredTicket): Promise<void> {
  for (const worker of ticket.workers) {
    if (worker.status !== "running") continue;
    const id = workerConversationId(worker.id);
    const run = await tx.doc(WorkerRunDoc, id);
    if (run.execution.kind === "queued" && run.resumeTaskId === undefined) continue;
    if ((await tx.doc(LiveDoc, id)).run || worker.activeTasks) run.pendingSpecChange = true;
  }
}

export async function editTicketInTx(
  tx: Tx,
  ticket: StoredTicket,
  input: TicketEdit,
): Promise<TicketRevisionEvent[]> {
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
  if (fields.some((field) => field !== "profile")) {
    if (isClosedTicket(ticket))
      throw new ProjectError(
        "invalid_request",
        "Reopen the Ticket before changing its requirements.",
      );
    ticket.specVersion++;
    if (ticket.status === "running") await queueSpecChangesInTx(tx, ticket);
    await refreshQueuedReplySpecs(tx, ticket.id, ticket.specVersion);
  }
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
