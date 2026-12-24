import { LiveDoc, type Tx } from "@earendil-works/pi-durable";
import {
  clipText,
  EVENT_TEXT_CHARS,
  isClosedTicket,
  isWorking,
  MAX_TODOS,
  progressSummary,
  TICKET_TITLE_CHARS,
  type TicketEdit,
  type TicketTodo,
  type TicketTodoInput,
  TODO_CHARS,
  TodoId,
} from "@eevee/protocol";
import {
  lastSerialCounter,
  nextSerialCounter,
  type StoredTicket,
  type StoredWorker,
  WorkerRunDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { EventDraft } from "./events.ts";
import { refreshQueuedReplySpecs } from "./notice.ts";
import { workerConversationId } from "./ticket-workers.ts";

export function ticketTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed === "") throw new ProjectError("invalid_request", "Ticket title must not be empty.");
  if (trimmed.length > TICKET_TITLE_CHARS)
    throw new ProjectError(
      "invalid_request",
      `Keep the Ticket title within ${TICKET_TITLE_CHARS} characters. Details belong in the body.`,
    );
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
    if (text !== undefined && text.length > TODO_CHARS)
      throw new ProjectError(
        "invalid_request",
        `Keep each to-do within ${TODO_CHARS} characters. Details belong in the body.`,
      );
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
  if (todos.length > MAX_TODOS)
    throw new ProjectError(
      "invalid_request",
      `A Ticket holds up to ${MAX_TODOS} to-dos. Split the work into more Tickets.`,
    );
  return { todos, lastTodo: last };
}

function sameTodoSpec(before: readonly TicketTodo[], after: readonly TicketTodo[]): boolean {
  return (
    before.length === after.length &&
    after.every((todo, index) => todo.id === before[index]?.id && todo.text === before[index]?.text)
  );
}

function checked(todo: TicketTodo): EventDraft {
  return {
    type: "todo.checked",
    data: { text: clipText(todo.text, EVENT_TEXT_CHARS), done: todo.done },
  };
}

export function setProgress(worker: StoredWorker, value: string): EventDraft[] {
  const progress = value.trim() || undefined;
  if (worker.progress === progress) return [];
  if (progress) worker.progress = progress;
  else delete worker.progress;
  return [{ type: "progress.set", worker, data: { text: progressSummary(progress) ?? "" } }];
}

async function queueSpecChangesInTx(tx: Tx, ticket: StoredTicket): Promise<void> {
  for (const worker of ticket.workers) {
    if (!isWorking(worker)) continue;
    const id = workerConversationId(worker.id);
    const run = await tx.doc(WorkerRunDoc, id);
    if (worker.status === "queued" && run.resumeTaskId === undefined) continue;
    if ((await tx.doc(LiveDoc, id)).run || worker.activeTasks) run.pendingSpecChange = true;
  }
}

export async function editTicketInTx(
  tx: Tx,
  ticket: StoredTicket,
  input: TicketEdit,
): Promise<EventDraft[]> {
  const title = input.title === undefined ? ticket.title : ticketTitle(input.title);
  const body = input.body ?? ticket.body;
  const profile = input.profile === undefined ? ticket.profile : input.profile?.trim() || undefined;
  const { todos, lastTodo } = applyTodos(ticket.todos, input.todos ?? [], ticket.lastTodo);
  const sameTodos = sameTodoSpec(ticket.todos, todos);
  const respecified = title !== ticket.title || body !== ticket.body || !sameTodos;
  const events: EventDraft[] = [];
  if (respecified || profile !== ticket.profile) events.push({ type: "ticket.edited", data: {} });
  if (sameTodos)
    events.push(
      ...todos.filter((todo, index) => todo.done !== ticket.todos[index]?.done).map(checked),
    );
  if (!events.length) return events;
  if (respecified) {
    if (isClosedTicket(ticket))
      throw new ProjectError(
        "invalid_request",
        "Reopen the Ticket before changing its requirements.",
      );
    ticket.specVersion++;
    await queueSpecChangesInTx(tx, ticket);
    await refreshQueuedReplySpecs(tx, ticket.id, ticket.specVersion);
  }
  Object.assign(ticket, { title, body, todos, lastTodo });
  if (profile) ticket.profile = profile;
  else delete ticket.profile;
  return events;
}
