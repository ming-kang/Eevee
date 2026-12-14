import { randomBytes } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  type ConversationId,
  configure,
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
  clipText,
  type DeleteRequest,
  parseFilePart,
  progressSummary,
  STEER_PREVIEW_CHARS,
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
  ProjectIndexDoc,
  RouterDispatchEntry,
  type StoredTicket,
  type TicketCloser,
  TicketRunDoc,
  TicketsDoc,
  type WorkerInput,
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
import { type MessageSendOptions, retainReceipts, wasSubmitted } from "./submissions.ts";
import { queueWorkerInput, SPEC_CHANGED_NOTE, workerInput } from "./worker-input.ts";
import type { WorkerLauncher } from "./worker-launcher.ts";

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

function ticketContent(stored: Readonly<StoredTicket>): TicketContent {
  return {
    title: stored.title,
    body: stored.body,
    todos: stored.todos.map((todo) => ({ ...todo })),
    ...(stored.progress === undefined ? {} : { progress: stored.progress }),
  };
}

export function toTicket(stored: Readonly<StoredTicket>): Ticket {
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
            ...(stored.report.entryRef === undefined
              ? {}
              : { entryRef: { ...stored.report.entryRef } }),
            at: stored.report.at,
          },
        }),
    ...(stored.run === undefined
      ? {}
      : {
          run: {
            ...stored.run,
            ...(stored.run.model === undefined ? {} : { model: { ...stored.run.model } }),
            ...(stored.run.failure === undefined ? {} : { failure: { ...stored.run.failure } }),
          },
        }),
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
): Promise<StoredTicket | undefined> {
  const doc = await reader.snapshot(TicketsDoc, context);
  return doc?.tickets.find((ticket) => ticket.run?.conversationId === conversationId);
}

async function requireTicketInTx(tx: Tx, ticketId: string): Promise<StoredTicket> {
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

export function formatTicketBrief(ticket: TicketContent): string {
  return [
    `<ticket title="${escapeAttribute(ticket.title)}">`,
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
  options: { readonly detached?: boolean; readonly keepMessages?: boolean } = {},
): Promise<void> {
  const { keepMessages, ...inboxOptions } = options;
  await invalidateTicketInboxInTx(tx, ticketId, now, inboxOptions);
  for (const submission of await invalidateTicketReportsInTx(tx, ticketId, { keepMessages })) {
    tx.settleSubmission(submission, { status: "unanswered", reason: "invalidated" });
  }
}

async function nextQueueSeq(tx: Tx): Promise<number> {
  const index = await tx.doc(ProjectIndexDoc);
  index.nextTicketQueueSeq = (index.nextTicketQueueSeq ?? 0) + 1;
  return index.nextTicketQueueSeq;
}

export type TicketSendOptions = MessageSendOptions &
  ({ readonly by: "user" } | { readonly by: "router"; readonly callId: string });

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
  const handle =
    before.run === undefined
      ? undefined
      : await harness.conversation(before.run.conversationId as ConversationId, context);
  const stored = await harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    assertExpectedRevision(`Ticket ${ticket.id}`, ticket, input.expectedRevision);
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
    if (specChanged && ticket.status === "running" && ticket.run !== undefined) {
      await notifySpecChangeInTx(tx, ticket, handle);
    }
    const statusEvents =
      input.status === undefined
        ? []
        : await closeTicketInTx(tx, ticket, input.status, options.by, now);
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
  const run = await tx.doc(TicketRunDoc, ticket.id, null);
  if (run.pendingPrompt !== undefined) return;
  if (ticket.run === undefined || conversation?.id !== ticket.run.conversationId) return;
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
  await withdrawTicketMessagesInTx(tx, ticket.id, now);
  const run = await tx.doc(TicketRunDoc, ticket.id, null);
  delete run.outcome;
  if (ticket.status === "running") {
    const queued = run.pendingPrompt !== undefined;
    delete run.pendingPrompt;
    delete run.pendingPromptFrom;
    delete run.queueSeq;
    delete run.queuedNoticed;
    if (!queued) {
      ticket.status = "stopping";
      run.stopBy = by;
      run.closeAs = status;
      if (ticket.run !== undefined) ticket.run.updatedAt = now;
      return [{ type: "ticket.status", data: { from: "running", to: "stopping" } }];
    }
  } else if (ticket.status === "stopping") {
    run.stopBy = by;
    run.closeAs = status;
    return [];
  }
  const from = ticket.status;
  if (from === status) return [];
  ticket.status = status;
  if (ticket.run !== undefined) ticket.run.updatedAt = now;
  const events: TicketEventDraft[] = [{ type: "ticket.status", data: { from, to: status } }];
  if (from === "running" && status === "stopped") {
    events.push({
      type: "run.ended",
      data: { outcome: "stopped", by, durationMs: Math.max(0, now - (run.runStartedAt ?? now)) },
    });
  }
  delete run.runStartedAt;
  return events;
}

export async function sendTicket(
  harness: Harness,
  launcher: WorkerLauncher,
  ticketId: string,
  content: UserInput,
  context: Context,
  options: TicketSendOptions,
): Promise<Ticket> {
  const empty =
    typeof content === "string"
      ? content.trim() === ""
      : !content.some((part) => part.type === "image" || part.text.trim() !== "");
  if (empty) {
    throw new ProjectError("invalid_message", "Ticket message must not be empty.");
  }
  const before = await readStoredTicket(harness, ticketId, context);
  if (before.status === "stopping") {
    throw new ProjectError(
      "ticket_busy",
      `Ticket ${before.id} is stopping; send again once it stops.`,
    );
  }
  const plan =
    before.run === undefined
      ? await launcher.planStart(before.profile === undefined ? {} : { profile: before.profile })
      : undefined;
  if (typeof content !== "string" && content.some((part) => part.type === "image")) {
    launcher.assertImageSupport(before.run?.model ?? plan?.model);
  }
  const handle =
    before.run === undefined
      ? undefined
      : await harness.conversation(before.run.conversationId as ConversationId, context);
  const input: WorkerInput = { from: options.by, content };
  return harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    if (ticket.status === "stopping") {
      throw new ProjectError(
        "ticket_busy",
        `Ticket ${ticket.id} is stopping; send again once it stops.`,
      );
    }
    const run = await tx.doc(TicketRunDoc, ticket.id, null);
    if (options.request && wasSubmitted(run.receipts, options.request)) return toTicket(ticket);
    const now = Date.now();
    if (options.request) {
      run.receipts = retainReceipts(run.receipts, { ...options.request, createdAt: now });
    }
    const running = ticket.status === "running";
    delete run.outcome;
    delete run.stopBy;
    delete run.closeAs;
    ticket.failedTasks = 0;
    const events: TicketEventDraft[] = [];
    if (ticket.run === undefined) {
      if (plan === undefined) {
        throw new ProjectError("ticket_busy", `Ticket ${ticket.id} changed; send again.`);
      }
      const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
      await configure(tx, conversation.id, plan.agent);
      ticket.run = {
        n: 1,
        conversationId: conversation.id,
        cwd: plan.cwd,
        ...(plan.profileId === undefined ? {} : { profile: plan.profileId }),
        ...(plan.model === undefined ? {} : { model: plan.model }),
        startedAt: now,
        updatedAt: now,
      };
    } else {
      ticket.run.updatedAt = now;
      if (!running) {
        ticket.run.n += 1;
        delete ticket.run.failure;
      }
    }
    if (!running) {
      events.push({ type: "ticket.status", data: { from: ticket.status, to: "running" } });
      ticket.status = "running";
      delete run.runStartedAt;
      delete run.editedPaths;
      delete ticket.report;
    } else {
      const preview =
        typeof content === "string"
          ? content
          : content
              .flatMap((part) =>
                part.type === "text" && !parseFilePart(part.text) ? [part.text] : [],
              )
              .join(" ") || "Attachment";
      events.push({
        type: "run.steered",
        data: { preview: clipText(preview.trim(), STEER_PREVIEW_CHARS), by: options.by },
      });
    }
    const live = running
      ? await tx.doc(LiveDoc, ticket.run.conversationId as ConversationId)
      : undefined;
    if (live?.run !== undefined) {
      if (handle?.id !== ticket.run.conversationId) {
        throw new ProjectError("ticket_busy", "Worker just started. Please send again.");
      }
      await handle.admit(
        tx,
        workerInput(
          input,
          run.specVersionRead === ticket.specVersion ? undefined : SPEC_CHANGED_NOTE,
          options.mode,
        ),
      );
    } else {
      if (run.pendingPrompt === undefined) {
        run.queueSeq = await nextQueueSeq(tx);
        delete run.queuedNoticed;
      }
      queueWorkerInput(run, input);
    }
    await withdrawTicketMessagesInTx(tx, ticket.id, now, { keepMessages: running });
    bumpRevision(ticket, now);
    await appendEvents(
      tx,
      events.map((draft) => ticketEvent(ticket, draft, { revised: true })),
    );
    if (options.by === "router" && typeof content === "string") {
      await tx.appendEntry(RouterDispatchEntry, ROOT_CONVERSATION_ID, {
        data: { callId: options.callId, ticketId: ticket.id, text: content, at: now },
      });
    }
    return toTicket(ticket);
  }, context);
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

async function requireWorkerTicketInTx(tx: Tx, conversationId: number): Promise<StoredTicket> {
  const { tickets } = await tx.doc(TicketsDoc);
  const ticket = tickets.find((item) => item.run?.conversationId === conversationId);
  if (ticket === undefined) {
    throw new ProjectError("not_ticket_worker", "This conversation is not bound to a Ticket.");
  }
  return ticket;
}

export function workerReadTicket(
  host: TicketHost,
  conversationId: number,
  context: Context,
): Promise<TicketContent> {
  return host.commit(async (tx) => {
    const ticket = await requireWorkerTicketInTx(tx, conversationId);
    const run = await tx.doc(TicketRunDoc, ticket.id, null);
    run.specVersionRead = ticket.specVersion;
    return ticketContent(ticket);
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
    const ticket = await requireWorkerTicketInTx(tx, conversationId);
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
      if (progress === "") delete ticket.progress;
      else ticket.progress = progress;
      events.push({ type: "progress.set", data: { text: progressSummary(progress) ?? "" } });
    }
    if (input.outcome !== undefined) {
      const run = await tx.doc(TicketRunDoc, ticket.id, null);
      run.outcome = input.outcome;
    }
    if (events.length > 0) {
      bumpRevision(ticket);
      await appendEvents(
        tx,
        events.map((draft) => ticketEvent(ticket, draft, { revised: true })),
      );
    }
    return ticketContent(ticket);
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
    const ticket = await requireWorkerTicketInTx(tx, api.conversationId);
    if (ticket.status !== "running") {
      throw new ProjectError("ticket_busy", "This Worker is no longer running.");
    }
    await admitNotice(tx, root, {
      data: { type: "ticket_message", ticketId: ticket.id },
      content: workerMessagePrefix(ticket.id) + message,
      requestId: `eevee.ticket.message:${api.taskId}`,
    });
    return ticketContent(ticket);
  }, context);
}
