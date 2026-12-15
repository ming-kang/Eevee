import { randomBytes } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  type ConversationId,
  type DocumentReader,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type ToolExecutionApi,
  type Tx,
  type UserInput,
} from "@earendil-works/pi-durable";
import {
  type CreateTicketRequest,
  type DeleteRequest,
  progressSummary,
  type Ticket,
  type TicketContent,
  type TicketEditedField,
  type TicketId,
  type TicketStatus,
  type TicketTodo,
  type TicketTodoInput,
  ticketPreview,
  type UpdateTicketRequest,
  workerMessagePrefix,
} from "@eevee/protocol";
import {
  type StoredTicket,
  type StoredWorker,
  type TicketCloser,
  TicketSubmissionsDoc,
  TicketsDoc,
  WorkerRunDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import {
  appendEvents,
  retireTicketStreamInTx,
  type TicketEventDraft,
  ticketEvent,
} from "./events.ts";
import { invalidateTicketInboxInTx } from "./inbox-ops.ts";
import { admitNotice, invalidateTicketReportsInTx } from "./notice.ts";
import { assertExpectedRevision, bumpRevision } from "./revision.ts";
import { settleTicketRunInTx, TicketResultsDoc } from "./ticket-results.ts";
import { currentWorker, findWorker, requireWorker, toWorker, workerRun } from "./ticket-workers.ts";
import { SPEC_CHANGED_NOTE, workerInput } from "./worker-input.ts";

type TicketHost = DocumentReader & {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
};

export const ACTIVE_TICKET_STATUSES: ReadonlySet<TicketStatus> = new Set(["running", "stopping"]);

export { SPEC_CHANGED_NOTE };

const escapeAttribute = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

export function ticketContent(
  stored: Readonly<StoredTicket>,
  worker?: StoredWorker,
): TicketContent {
  return {
    title: stored.title,
    body: stored.body,
    todos: stored.todos.map((todo) => ({ ...todo })),
    ...(worker?.assignment && { assignment: worker.assignment }),
    ...(worker?.progress && { progress: worker.progress }),
  };
}

export function toTicket(stored: Readonly<StoredTicket>): Ticket {
  const worker = currentWorker(stored);
  return {
    id: stored.id,
    ...ticketContent(stored),
    ...(stored.profile === undefined ? {} : { profile: stored.profile }),
    status: stored.status,
    ...(stored.report === undefined
      ? {}
      : {
          report: {
            text: stored.report.text,
            editedPaths: [...stored.report.editedPaths],
            entryRef: { ...stored.report.entryRef },
            at: stored.report.at,
          },
        }),
    workers: stored.workers.map(toWorker),
    ...(worker && { run: workerRun(worker) }),
    ...(worker?.progress && { progress: worker.progress }),
    activeTasks: stored.activeTasks,
    failedTasks: stored.failedTasks,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    revision: stored.revision,
  };
}

function ticketTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed === "") throw new ProjectError("invalid_message", "Ticket title must not be empty.");
  return trimmed;
}

function detachTicket(ticket: Readonly<StoredTicket>): StoredTicket {
  return JSON.parse(JSON.stringify(ticket)) as StoredTicket;
}

export async function listStoredTickets(
  reader: DocumentReader,
  context: Context,
): Promise<StoredTicket[]> {
  return (
    (await reader.snapshot(TicketsDoc, context))?.tickets.map((ticket) => ({ ...ticket })) ?? []
  );
}

export async function listTickets(reader: DocumentReader, context: Context): Promise<Ticket[]> {
  const doc = await reader.snapshot(TicketsDoc, context);
  return (doc?.tickets ?? []).map((ticket) => toTicket(ticket));
}

export async function readStoredTicket(
  reader: DocumentReader,
  ticketId: string,
  context: Context,
): Promise<StoredTicket> {
  const id = ticketId.trim();
  const doc = await reader.snapshot(TicketsDoc, context);
  const ticket = doc?.tickets.find((item) => item.id === id);
  if (ticket === undefined) throw new ProjectError("ticket_not_found", `Unknown Ticket ${id}.`);
  return ticket;
}

export async function readTicket(
  reader: DocumentReader,
  ticketId: string,
  context: Context,
): Promise<Ticket> {
  return toTicket(await readStoredTicket(reader, ticketId, context));
}

export async function ticketForConversation(
  reader: DocumentReader,
  conversationId: number,
  context: Context,
) {
  const doc = await reader.snapshot(TicketsDoc, context);
  return findWorker(doc?.tickets ?? [], conversationId);
}

export async function requireTicketInTx(tx: Tx, ticketId: string): Promise<StoredTicket> {
  const { tickets } = await tx.doc(TicketsDoc);
  const id = ticketId.trim();
  const ticket = tickets.find((item) => item.id === id);
  if (ticket === undefined) throw new ProjectError("ticket_not_found", `Unknown Ticket ${id}.`);
  return ticket;
}

export function applyTodoList(
  current: readonly TicketTodo[],
  input: readonly TicketTodoInput[],
  nextSeq: number,
): { readonly todos: TicketTodo[]; readonly nextSeq: number } {
  const existing = new Map(current.map((todo) => [todo.id, todo]));
  const seen = new Set<string>();
  let seq = nextSeq;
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
    const id = `t${seq++}`;
    return { id, text, done: item.done ?? false };
  });
  return { todos, nextSeq: seq };
}

export async function createTicketInTx(
  tx: Tx,
  input: CreateTicketRequest,
  now = Date.now(),
): Promise<Ticket> {
  const title = ticketTitle(input.title);
  const profile = input.profile?.trim();
  const doc = await tx.doc(TicketsDoc);
  let id: TicketId;
  do id = `tk-${randomBytes(4).toString("hex")}`;
  while (doc.tickets.some((item) => item.id === id));
  const { todos, nextSeq } = applyTodoList(
    [],
    (input.todos ?? []).map((todo) => ({ text: todo.text, ...(todo.done ? { done: true } : {}) })),
    1,
  );
  const ticket: StoredTicket = {
    id,
    title,
    body: input.body ?? "",
    todos,
    status: "draft",
    workers: [],
    ...(profile ? { profile } : {}),
    activeTasks: 0,
    failedTasks: 0,
    createdAt: now,
    updatedAt: now,
    revision: 1,
    specVersion: 1,
    nextTodoSeq: nextSeq,
  };
  doc.tickets.push(ticket);
  const preview = ticketPreview(ticket.body);
  await appendEvents(tx, [
    ticketEvent(
      ticket,
      {
        type: "ticket.created",
        data: {
          title,
          todos: todos.map((todo) => ({ ...todo })),
          ...(ticket.profile === undefined ? {} : { profile: ticket.profile }),
          ...(preview === undefined ? {} : { preview }),
        },
      },
      { revised: true },
    ),
  ]);
  return toTicket(ticket);
}

export function createTicket(
  host: TicketHost,
  input: CreateTicketRequest,
  context: Context,
): Promise<Ticket> {
  return host.commit((tx) => createTicketInTx(tx, input), context);
}

export function formatTicketBody({ body, todos, progress }: TicketContent): string {
  const parts = [body.trim()];
  if (todos.length > 0) {
    parts.push(
      [
        "To-dos:",
        ...todos.map((todo) => `- [${todo.done ? "x" : " "}] ${todo.id} ${todo.text}`),
      ].join("\n"),
    );
  }
  if (progress) parts.push(`Progress: ${progress}`);
  return parts.filter(Boolean).join("\n\n");
}

export function referenceTicket(
  ticket: Pick<Ticket, "id" | "title">,
  content: UserInput,
): UserInput {
  const reference = `<ticket id="${ticket.id}" title="${escapeAttribute(ticket.title.replace(/\s+/g, " "))}"></ticket>`;
  return typeof content === "string"
    ? `${reference}\n\n${content}`
    : [{ type: "text", text: reference }, ...content];
}

export function formatTicketBrief(ticket: TicketContent, opening?: UserInput): string {
  const { assignment } = ticket;
  const alreadyProvided =
    typeof opening === "string"
      ? opening.trim() === assignment
      : opening?.some((part) => part.type === "text" && part.text.trim() === assignment);
  return [
    `<ticket title="${escapeAttribute(ticket.title)}">`,
    assignment && assignment !== ticket.title && !alreadyProvided
      ? `Assignment: ${assignment}`
      : "",
    formatTicketBody(ticket),
    "</ticket>",
  ]
    .filter(Boolean)
    .join("\n");
}

export async function withdrawTicketMessagesInTx(
  tx: Tx,
  ticketId: TicketId,
  now: number,
  options: {
    readonly detached?: boolean;
    readonly keepMessages?: boolean;
    readonly conversationId?: number;
  } = {},
): Promise<void> {
  const { keepMessages, ...inboxOptions } = options;
  await invalidateTicketInboxInTx(tx, ticketId, now, inboxOptions);
  for (const submission of await invalidateTicketReportsInTx(tx, ticketId, {
    keepMessages,
    conversationId: options.conversationId,
  })) {
    tx.settleSubmission(submission, { status: "unanswered", reason: "invalidated" });
  }
}

export type TicketUpdateOptions = {
  readonly by: TicketCloser;
  readonly expectedRevision?: number;
};

function onlyChecksChanged(before: readonly TicketTodo[], after: readonly TicketTodo[]): boolean {
  return (
    before.length === after.length &&
    after.every((todo, index) => todo.id === before[index]?.id && todo.text === before[index]?.text)
  );
}

export async function updateTicket(
  harness: Harness,
  ticketId: string,
  input: UpdateTicketRequest,
  context: Context,
  options: TicketUpdateOptions = { by: "user" },
): Promise<Ticket> {
  const before = await readStoredTicket(harness, ticketId, context);
  const current = currentWorker(before);
  const handle =
    current && (await harness.conversation(current.conversationId as ConversationId, context));
  const stored = await harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    assertExpectedRevision(`Ticket ${ticket.id}`, ticket, input.expectedRevision);
    if (input.status === "stopped") {
      if (input.conversationId === undefined)
        throw new ProjectError("invalid_message", "Select the Worker to stop.");
      const target = requireWorker(ticket, input.conversationId);
      if (currentWorker(ticket)?.conversationId !== target.conversationId)
        throw new ProjectError("ticket_busy", "This Worker is not the current run.");
    } else if (input.conversationId !== undefined)
      throw new ProjectError(
        "invalid_message",
        "conversationId is only valid for stopping a Worker.",
      );
    const now = Date.now();
    const fields: TicketEditedField[] = [];
    const checks: TicketTodo[] = [];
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
    if (input.todos !== undefined) {
      const { todos, nextSeq } = applyTodoList(ticket.todos, input.todos, ticket.nextTodoSeq);
      if (JSON.stringify(todos) !== JSON.stringify(ticket.todos)) {
        if (onlyChecksChanged(ticket.todos, todos)) {
          checks.push(...todos.filter((todo, index) => todo.done !== ticket.todos[index]?.done));
        } else {
          fields.push("todos");
        }
        ticket.todos = todos;
      }
      ticket.nextTodoSeq = nextSeq;
    }
    if (input.profile !== undefined) {
      const profile = input.profile?.trim() || undefined;
      if (profile !== ticket.profile) {
        if (profile === undefined) delete ticket.profile;
        else ticket.profile = profile;
        fields.push("profile");
      }
    }
    const specChanged = checks.length > 0 || fields.some((field) => field !== "profile");
    if (specChanged) ticket.specVersion += 1;
    if (specChanged && ticket.status === "running" && !input.status) {
      await notifySpecChangeInTx(tx, ticket, handle);
    }
    const statusEvents =
      input.status === undefined
        ? []
        : await closeTicketInTx(tx, ticket, input.status, options.by, now);
    if (input.status !== undefined)
      await withdrawTicketMessagesInTx(
        tx,
        ticket.id,
        now,
        input.conversationId === undefined ? {} : { conversationId: input.conversationId },
      );
    if (fields.length === 0 && checks.length === 0 && statusEvents.length === 0) {
      return detachTicket(ticket);
    }
    bumpRevision(ticket, now);
    const edited: TicketEventDraft[] =
      fields.length === 0
        ? []
        : [
            {
              type: "ticket.edited",
              data: {
                fields,
                ...(fields.includes("title") ? { title: ticket.title } : {}),
                ...(fields.includes("todos")
                  ? { todos: ticket.todos.map((todo) => ({ ...todo })) }
                  : {}),
                ...(fields.includes("profile") ? { profile: ticket.profile ?? null } : {}),
                ...(fields.includes("body") ? { preview: ticketPreview(ticket.body) ?? null } : {}),
              },
            },
          ];
    await appendEvents(
      tx,
      [
        ...edited,
        ...checks.map(
          (todo): TicketEventDraft => ({
            type: "todo.checked",
            data: { todoId: todo.id, text: todo.text, done: todo.done, by: options.by },
          }),
        ),
        ...statusEvents,
      ].map((draft) => ticketEvent(ticket, draft, { revised: true })),
    );
    return detachTicket(ticket);
  }, context);
  return toTicket(stored);
}

async function notifySpecChangeInTx(
  tx: Tx,
  ticket: StoredTicket,
  conversation: Conversation | undefined,
): Promise<void> {
  if (!conversation || conversation.id !== currentWorker(ticket)?.conversationId) return;
  const run = await tx.doc(WorkerRunDoc, conversation.id);
  if (run.pendingPrompt !== undefined) return;
  const live = await tx.doc(LiveDoc, conversation.id);
  if (live.run === undefined) return;
  await conversation.admit(tx, workerInput({ from: "router", content: SPEC_CHANGED_NOTE }));
}

async function closeTicketInTx(
  tx: Tx,
  ticket: StoredTicket,
  status: "stopped" | "done",
  by: TicketCloser,
  now: number,
): Promise<TicketEventDraft[]> {
  const worker = currentWorker(ticket);
  const from = ticket.status;
  if (from === "running" || from === "stopping") {
    if (!worker) throw new ProjectError("invalid_action", "Active Ticket has no Worker.");
    const run = await tx.doc(WorkerRunDoc, worker.conversationId as ConversationId);
    if (run.pendingPrompt !== undefined) {
      delete run.pendingPrompt;
      delete run.queueSeq;
      delete run.queuedNoticed;
      return settleTicketRunInTx(tx, ticket, run, now, status, by);
    }
    run.stopBy = by;
    run.closeAs = status;
    if (from === "stopping") return [];
    ticket.status = "stopping";
    worker.updatedAt = now;
    return [{ type: "ticket.status", data: { from, to: "stopping" } }];
  }
  if (from === status) return [];
  ticket.status = status;
  return [{ type: "ticket.status", data: { from, to: status } }];
}

export function deleteTicket(
  host: TicketHost,
  ticketId: string,
  context: Context,
  input: DeleteRequest = {},
): Promise<string> {
  const id = ticketId.trim();
  return host.commit(async (tx) => {
    const { tickets } = await tx.doc(TicketsDoc);
    const index = tickets.findIndex((item) => item.id === id);
    const ticket = tickets[index];
    if (ticket === undefined) throw new ProjectError("ticket_not_found", `Unknown Ticket ${id}.`);
    assertExpectedRevision(`Ticket ${id}`, ticket, input.expectedRevision);
    if (ACTIVE_TICKET_STATUSES.has(ticket.status)) {
      throw new ProjectError("ticket_busy", `Ticket ${id} is ${ticket.status}; stop it first.`);
    }
    if (ticket.activeTasks > 0) {
      throw new ProjectError("ticket_busy", `Stop background tasks before deleting Ticket ${id}.`);
    }
    await withdrawTicketMessagesInTx(tx, ticket.id, Date.now(), { detached: true });
    tickets.splice(index, 1);
    await tx.retireDoc(TicketResultsDoc, id);
    await tx.retireDoc(TicketSubmissionsDoc, id);
    await retireTicketStreamInTx(tx, id);
    await appendEvents(tx, [{ type: "ticket.deleted", data: { ticketId: id } }]);
    return id;
  }, context);
}

export async function markTicketSeen(
  host: TicketHost,
  ticketId: string,
  context: Context,
): Promise<Ticket> {
  const stored = await host.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    if (ticket.failedTasks > 0) {
      ticket.failedTasks = 0;
      await appendEvents(tx, [ticketEvent(ticket, { type: "ticket.seen", data: {} })]);
    }
    return detachTicket(ticket);
  }, context);
  return toTicket(stored);
}

async function requireWorkerTicketInTx(tx: Tx, conversationId: number) {
  const { tickets } = await tx.doc(TicketsDoc);
  const owner = findWorker(tickets, conversationId);
  if (!owner)
    throw new ProjectError("not_ticket_worker", "This conversation is not bound to a Ticket.");
  if (
    owner.ticket.status !== "running" ||
    currentWorker(owner.ticket)?.conversationId !== conversationId
  )
    throw new ProjectError("ticket_busy", "This Worker is no longer running.");
  return owner;
}

export function workerReadTicket(
  host: TicketHost,
  conversationId: number,
  context: Context,
): Promise<TicketContent> {
  return host.commit(async (tx) => {
    const { ticket, worker } = await requireWorkerTicketInTx(tx, conversationId);
    const run = await tx.doc(WorkerRunDoc, conversationId as ConversationId);
    run.specVersionRead = ticket.specVersion;
    return ticketContent(ticket, worker);
  }, context);
}

export type WorkerTicketUpdate = {
  readonly progress?: string;
  readonly check?: readonly string[];
  readonly uncheck?: readonly string[];
  readonly outcome?: "done" | "blocked";
};

export function workerUpdateTicket(
  host: TicketHost,
  conversationId: number,
  input: WorkerTicketUpdate,
  context: Context,
): Promise<TicketContent> {
  return host.commit(async (tx) => {
    const { ticket, worker } = await requireWorkerTicketInTx(tx, conversationId);
    const events: TicketEventDraft[] = [];
    const setDone = (ids: readonly string[] | undefined, done: boolean) => {
      for (const id of ids ?? []) {
        const todo = ticket.todos.find((item) => item.id === id.trim());
        if (todo === undefined) {
          throw new ProjectError(
            "invalid_message",
            `Unknown to-do ${id}. Known to-dos: ${ticket.todos.map((item) => item.id).join(", ") || "none"}.`,
          );
        }
        if (todo.done === done) continue;
        todo.done = done;
        events.push({
          type: "todo.checked",
          data: { todoId: todo.id, text: todo.text, done, by: "worker" },
        });
      }
    };
    setDone(input.check, true);
    setDone(input.uncheck, false);
    if (input.progress !== undefined) {
      const progress = input.progress.trim();
      if (progress === "") delete worker.progress;
      else worker.progress = progress;
      events.push({ type: "progress.set", data: { text: progressSummary(progress) ?? "" } });
    }
    if (input.outcome !== undefined) {
      const run = await tx.doc(WorkerRunDoc, conversationId as ConversationId);
      run.outcome = input.outcome;
    }
    if (events.length > 0) {
      bumpRevision(ticket);
      await appendEvents(
        tx,
        events.map((draft) => ticketEvent(ticket, draft, { revised: true })),
      );
    }
    return ticketContent(ticket, worker);
  }, context);
}

export async function workerSendMessage(
  api: ToolExecutionApi,
  message: string,
  context: Context,
): Promise<TicketContent> {
  const root = await api.conversation(ROOT_CONVERSATION_ID, context);
  if (!root) throw new ProjectError("not_ready", "Router is not available.");
  return api.commit(async (tx) => {
    const { ticket, worker } = await requireWorkerTicketInTx(tx, api.conversationId);
    await admitNotice(tx, root, {
      data: {
        type: "ticket_message",
        ticketId: ticket.id,
        conversationId: worker.conversationId,
        run: worker.n,
      },
      content: workerMessagePrefix(ticket.id, worker.conversationId, worker.n) + message,
      requestId: `eevee.ticket.message:${api.taskId}`,
    });
    return ticketContent(ticket, worker);
  }, context);
}
