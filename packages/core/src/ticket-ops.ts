import { randomBytes } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  type ConversationId,
  configure,
  type DocumentReader,
  type Harness,
  LiveDoc,
  type Tx,
} from "@earendil-works/pi-durable";
import { isTaskActiveStatus, listConversationTasks } from "@eevee/agent";
import type {
  CreateTicketRequest,
  DeleteRequest,
  Ticket,
  TicketId,
  TicketStatus,
  TicketTodo,
  TicketTodoInput,
  UpdateTicketRequest,
} from "@eevee/protocol";
import {
  ProjectIndexDoc,
  ROUTER_MESSAGE_ENTRY_KIND,
  type StoredTicket,
  type TicketCloser,
  TicketReportsDoc,
  TicketRunDoc,
  TicketsDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { invalidateTicketInboxInTx } from "./inbox-ops.ts";
import { invalidateTicketReportsInTx } from "./notice.ts";
import { assertExpectedRevision, bumpRevision } from "./revision.ts";
import type { WorkerLauncher } from "./worker-launcher.ts";

type TicketHost = DocumentReader & {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
};

export const ACTIVE_TICKET_STATUSES: ReadonlySet<TicketStatus> = new Set(["running", "stopping"]);

export const SPEC_CHANGED_NOTE =
  "The Ticket's spec or to-dos changed since you last read it. Run ticket read before continuing.";

const FAILED_TASK_STATUSES = new Set(["failed", "timed_out", "interrupted"]);

const escapeAttribute = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

export type TicketTaskCounts = { readonly activeTasks: number; readonly failedTasks: number };

export function toTicket(stored: Readonly<StoredTicket>, counts?: TicketTaskCounts): Ticket {
  return {
    id: stored.id,
    title: stored.title,
    body: stored.body,
    todos: stored.todos.map((todo) => ({ ...todo })),
    ...(stored.progress === undefined ? {} : { progress: stored.progress }),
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
    activeTasks: counts?.activeTasks ?? 0,
    failedTasks: counts?.failedTasks ?? 0,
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

async function taskCounts(
  reader: DocumentReader,
  stored: Readonly<StoredTicket>,
  context: Context,
): Promise<TicketTaskCounts> {
  if (stored.run === undefined) return { activeTasks: 0, failedTasks: 0 };
  const tasks = await listConversationTasks(
    reader,
    stored.run.conversationId as ConversationId,
    context,
  );
  const since = stored.lastSentAt ?? 0;
  let activeTasks = 0;
  let failedTasks = 0;
  for (const task of tasks) {
    if (isTaskActiveStatus(task.status)) activeTasks++;
    else if (FAILED_TASK_STATUSES.has(task.status) && (task.endedAt ?? task.startedAt) >= since) {
      failedTasks++;
    }
  }
  return { activeTasks, failedTasks };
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
  return Promise.all(
    (doc?.tickets ?? []).map(async (ticket) =>
      toTicket(ticket, await taskCounts(reader, ticket, context)),
    ),
  );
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
  const ticket = await readStoredTicket(reader, ticketId, context);
  return toTicket(ticket, await taskCounts(reader, ticket, context));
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
    createdAt: now,
    updatedAt: now,
    revision: 1,
    specVersion: 1,
    nextTodoSeq: nextSeq,
  };
  doc.tickets.push(ticket);
  return toTicket(ticket);
}

export function createTicket(
  host: TicketHost,
  input: CreateTicketRequest,
  context: Context,
): Promise<Ticket> {
  return host.commit((tx) => createTicketInTx(tx, input), context);
}

export function formatTicketBrief(ticket: Readonly<StoredTicket>): string {
  const lines = [`<ticket id="${ticket.id}" title="${escapeAttribute(ticket.title)}">`];
  const body = ticket.body.trim();
  if (body !== "") lines.push(body);
  if (ticket.todos.length > 0) {
    if (body !== "") lines.push("");
    lines.push("To-dos:");
    for (const todo of ticket.todos) {
      lines.push(`- [${todo.done ? "x" : " "}] ${todo.id} ${todo.text}`);
    }
  }
  lines.push("</ticket>");
  return lines.join("\n");
}

async function withdrawTicketMessagesInTx(tx: Tx, ticketId: TicketId, now: number): Promise<void> {
  await invalidateTicketInboxInTx(tx, ticketId, now);
  for (const submission of await invalidateTicketReportsInTx(tx, ticketId)) {
    tx.settleSubmission(submission, { status: "unanswered", reason: "invalidated" });
  }
}

async function nextQueueSeq(tx: Tx): Promise<number> {
  const index = await tx.doc(ProjectIndexDoc);
  index.nextTicketQueueSeq = (index.nextTicketQueueSeq ?? 0) + 1;
  return index.nextTicketQueueSeq;
}

export type TicketUpdateOptions = {
  readonly by: TicketCloser;
  readonly expectedRevision?: number;
};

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
    let specChanged = false;
    if (input.title !== undefined) {
      const title = ticketTitle(input.title);
      if (title !== ticket.title) {
        ticket.title = title;
        specChanged = true;
      }
    }
    if (input.body !== undefined && input.body !== ticket.body) {
      ticket.body = input.body;
      specChanged = true;
    }
    if (input.todos !== undefined) {
      const { todos, nextSeq } = applyTodoList(ticket.todos, input.todos, ticket.nextTodoSeq);
      if (JSON.stringify(todos) !== JSON.stringify(ticket.todos)) {
        ticket.todos = todos;
        specChanged = true;
      }
      ticket.nextTodoSeq = nextSeq;
    }
    if (input.profile !== undefined) {
      const profile = input.profile?.trim();
      if (profile) ticket.profile = profile;
      else delete ticket.profile;
    }
    if (specChanged) ticket.specVersion += 1;
    if (specChanged && ticket.status === "running" && ticket.run !== undefined) {
      await notifySpecChangeInTx(tx, ticket, handle);
    }
    if (input.status !== undefined)
      await closeTicketInTx(tx, ticket, input.status, options.by, now);
    bumpRevision(ticket, now);
    return detachTicket(ticket);
  }, context);
  return toTicket(stored, await taskCounts(harness, stored, context));
}

async function notifySpecChangeInTx(
  tx: Tx,
  ticket: StoredTicket,
  conversation: Conversation | undefined,
): Promise<void> {
  const run = await tx.doc(TicketRunDoc, ticket.id, null);
  if (run.pendingPrompt !== undefined) {
    run.pendingPrompt = `${run.pendingPrompt}\n\n${SPEC_CHANGED_NOTE}`;
    return;
  }
  if (ticket.run === undefined || conversation?.id !== ticket.run.conversationId) return;
  const live = await tx.doc(LiveDoc, conversation.id);
  if (live.run === undefined) return;
  await conversation.admit(tx, {
    type: "input",
    content: SPEC_CHANGED_NOTE,
    whenBusy: "steer",
    entry: { kind: ROUTER_MESSAGE_ENTRY_KIND, data: { from: "router" } },
  });
}

async function closeTicketInTx(
  tx: Tx,
  ticket: StoredTicket,
  status: "stopped" | "done",
  by: TicketCloser,
  now: number,
): Promise<void> {
  await withdrawTicketMessagesInTx(tx, ticket.id, now);
  const run = await tx.doc(TicketRunDoc, ticket.id, null);
  delete run.outcome;
  if (ticket.status === "running") {
    const queued = run.pendingPrompt !== undefined;
    delete run.pendingPrompt;
    delete run.pendingPromptFrom;
    delete run.queueSeq;
    if (!queued) {
      ticket.status = "stopping";
      run.stopBy = by;
      run.closeAs = status;
      if (ticket.run !== undefined) ticket.run.updatedAt = now;
      return;
    }
  } else if (ticket.status === "stopping") {
    run.stopBy = by;
    run.closeAs = status;
    return;
  }
  const wasActive = ticket.status === "running";
  ticket.status = status;
  if (ticket.run !== undefined) ticket.run.updatedAt = now;
  if (wasActive && status === "stopped" && by === "user") {
    await queueStoppedNoticeInTx(tx, ticket, now);
  }
}

export async function queueStoppedNoticeInTx(
  tx: Tx,
  ticket: Readonly<StoredTicket>,
  now: number,
): Promise<void> {
  if (ticket.run === undefined) return;
  const reports = await tx.doc(TicketReportsDoc);
  reports.pending.push({
    ticketId: ticket.id,
    status: "stopped",
    conversationId: ticket.run.conversationId,
    content: "stopped by the user from the board.",
    finishedAt: now,
    urgent: true,
  });
}

export async function sendTicket(
  harness: Harness,
  launcher: WorkerLauncher,
  ticketId: string,
  content: string,
  context: Context,
  options: { readonly by: TicketCloser },
): Promise<Ticket> {
  if (content.trim() === "") {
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
  const handle =
    before.run === undefined
      ? undefined
      : await harness.conversation(before.run.conversationId as ConversationId, context);
  const fromRouter = options.by === "router";
  const stored = await harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    if (ticket.status === "stopping") {
      throw new ProjectError(
        "ticket_busy",
        `Ticket ${ticket.id} is stopping; send again once it stops.`,
      );
    }
    const now = Date.now();
    await withdrawTicketMessagesInTx(tx, ticket.id, now);
    const run = await tx.doc(TicketRunDoc, ticket.id, null);
    delete run.outcome;
    delete run.stopBy;
    delete run.closeAs;
    ticket.lastSentAt = now;
    if (ticket.run === undefined) {
      if (plan === undefined) {
        throw new ProjectError("ticket_busy", `Ticket ${ticket.id} changed; send again.`);
      }
      const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
      await configure(tx, conversation.id, plan.agent);
      ticket.run = {
        conversationId: conversation.id,
        cwd: plan.cwd,
        ...(plan.profileId === undefined ? {} : { profile: plan.profileId }),
        ...(plan.model === undefined ? {} : { model: plan.model }),
        startedAt: now,
        updatedAt: now,
      };
      ticket.status = "running";
      run.pendingPrompt = `${formatTicketBrief(ticket)}\n\n${content}`;
      if (fromRouter) run.pendingPromptFrom = "router";
      else delete run.pendingPromptFrom;
      run.queueSeq = await nextQueueSeq(tx);
      run.specVersionRead = ticket.specVersion;
      bumpRevision(ticket, now);
      return detachTicket(ticket);
    }
    const message =
      run.specVersionRead === ticket.specVersion ? content : `${SPEC_CHANGED_NOTE}\n\n${content}`;
    ticket.run.updatedAt = now;
    if (ticket.status === "running") {
      const live = await tx.doc(LiveDoc, ticket.run.conversationId as ConversationId);
      if (live.run !== undefined && handle?.id === ticket.run.conversationId) {
        await handle.admit(tx, {
          type: "input",
          content: message,
          whenBusy: "steer",
          ...(fromRouter
            ? { entry: { kind: ROUTER_MESSAGE_ENTRY_KIND, data: { from: "router" } } }
            : {}),
        });
      } else if (run.pendingPrompt !== undefined) {
        run.pendingPrompt = `${run.pendingPrompt}\n\n${message}`;
        if (!fromRouter) delete run.pendingPromptFrom;
      } else {
        run.pendingPrompt = message;
        if (fromRouter) run.pendingPromptFrom = "router";
        else delete run.pendingPromptFrom;
        run.queueSeq = await nextQueueSeq(tx);
      }
    } else {
      ticket.status = "running";
      delete ticket.run.failure;
      run.pendingPrompt = message;
      if (fromRouter) run.pendingPromptFrom = "router";
      else delete run.pendingPromptFrom;
      run.queueSeq = await nextQueueSeq(tx);
    }
    bumpRevision(ticket, now);
    return detachTicket(ticket);
  }, context);
  return toTicket(stored, await taskCounts(harness, stored, context));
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
    await withdrawTicketMessagesInTx(tx, ticket.id, Date.now());
    tickets.splice(index, 1);
    return id;
  }, context);
}

async function requireWorkerTicketInTx(tx: Tx, conversationId: number): Promise<StoredTicket> {
  const { tickets } = await tx.doc(TicketsDoc);
  const ticket = tickets.find((item) => item.run?.conversationId === conversationId);
  if (ticket === undefined) {
    throw new ProjectError("not_ticket_worker", "This conversation is not bound to a Ticket.");
  }
  return ticket;
}

export async function workerReadTicket(
  host: TicketHost,
  conversationId: number,
  context: Context,
): Promise<Ticket> {
  const stored = await host.commit(async (tx) => {
    const ticket = await requireWorkerTicketInTx(tx, conversationId);
    const run = await tx.doc(TicketRunDoc, ticket.id, null);
    run.specVersionRead = ticket.specVersion;
    return detachTicket(ticket);
  }, context);
  return toTicket(stored, await taskCounts(host, stored, context));
}

export type WorkerTicketUpdate = {
  readonly progress?: string;
  readonly check?: readonly string[];
  readonly uncheck?: readonly string[];
  readonly outcome?: "done" | "blocked";
};

export async function workerUpdateTicket(
  host: TicketHost,
  conversationId: number,
  input: WorkerTicketUpdate,
  context: Context,
): Promise<Ticket> {
  const stored = await host.commit(async (tx) => {
    const ticket = await requireWorkerTicketInTx(tx, conversationId);
    const setDone = (ids: readonly string[] | undefined, done: boolean) => {
      for (const id of ids ?? []) {
        const todo = ticket.todos.find((item) => item.id === id.trim());
        if (todo === undefined) {
          throw new ProjectError(
            "invalid_message",
            `Unknown to-do ${id}. Known to-dos: ${ticket.todos.map((item) => item.id).join(", ") || "none"}.`,
          );
        }
        todo.done = done;
      }
    };
    setDone(input.check, true);
    setDone(input.uncheck, false);
    if (input.progress !== undefined) {
      const progress = input.progress.trim();
      if (progress === "") delete ticket.progress;
      else ticket.progress = progress;
    }
    if (input.outcome !== undefined) {
      const run = await tx.doc(TicketRunDoc, ticket.id, null);
      run.outcome = input.outcome;
    }
    bumpRevision(ticket);
    return detachTicket(ticket);
  }, context);
  return toTicket(stored, await taskCounts(host, stored, context));
}
