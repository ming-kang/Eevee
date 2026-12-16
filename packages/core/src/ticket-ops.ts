import { randomBytes } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type DocumentReader,
  defineSignal,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type ToolExecutionApi,
  type Tx,
  type UserInput,
} from "@earendil-works/pi-durable";
import { lit } from "@earendil-works/pi-schema";
import {
  type CreateTicketRequest,
  type DeleteRequest,
  type Ticket,
  type TicketContent,
  type TicketId,
  type TicketResultsResponse,
  type TicketStatus,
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
import { appendEvents, retireTicketStreamInTx, ticketEvent } from "./events.ts";
import { invalidateTicketInboxInTx } from "./inbox-ops.ts";
import {
  admitNotice,
  invalidateTicketReportsInTx,
  refreshQueuedReportSpecs,
  type TicketNoticeScope,
} from "./notice.ts";
import { assertExpectedRevision, bumpRevision } from "./revision.ts";
import { checkCompletionRequest } from "./ticket-acceptance.ts";
import { applyTodoList, editTicket, setProgress, ticketTitle } from "./ticket-edits.ts";
import { reportIndexInTx, TicketResultsDoc } from "./ticket-results.ts";
import { closeTicketInTx } from "./ticket-stop.ts";
import { findWorker, latestDispatch, toWorker, workerRun } from "./ticket-workers.ts";
import { SPEC_CHANGED_NOTE } from "./worker-input.ts";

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
    ...(worker?.progress && { progress: worker.progress }),
  };
}

export async function workerBriefInTx(
  tx: Tx,
  ticket: StoredTicket,
  worker: StoredWorker,
): Promise<TicketContent> {
  return {
    ...ticketContent(ticket, worker),
    reportIndex: await reportIndexInTx(tx, ticket.id, worker),
  };
}

export function toTicket(stored: Readonly<StoredTicket>): Ticket {
  const worker = latestDispatch(stored);
  return {
    id: stored.id,
    specVersion: stored.specVersion,
    ...(stored.closedThrough !== undefined && { closedThrough: stored.closedThrough }),
    ...(stored.acceptance && {
      acceptance: { ...stored.acceptance, runs: [...stored.acceptance.runs] },
    }),
    ...ticketContent(stored),
    ...(stored.profile === undefined ? {} : { profile: stored.profile }),
    status: stored.status,
    ...(stored.report === undefined
      ? {}
      : {
          report: {
            specVersion: stored.report.specVersion,
            text: stored.report.text,
            editedPaths: [...stored.report.editedPaths],
            entryRef: { ...stored.report.entryRef },
            at: stored.report.at,
          },
        }),
    workers: stored.workers.map(toWorker),
    ...(worker && { run: workerRun(worker) }),
    activeTasks: stored.activeTasks,
    failedTasks: stored.failedTasks,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    revision: stored.revision,
  };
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
          specVersion: ticket.specVersion,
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

export function reportReviewLabel(accepted?: boolean): string {
  return accepted === undefined ? "[pending]" : accepted ? "[approved]" : "[rejected]";
}

export function formatReportIndex({ results, more }: TicketResultsResponse): string {
  const last = results.at(-1);
  if (!last) return "";
  const lines = results.map((row) => {
    const label = row.description ?? row.workerTitle ?? `Worker-${row.conversationId}`;
    const status = row.outcome === "blocked" ? " [blocked]" : "";
    return `${row.reportId}${status} ${escapeAttribute(label)} ${reportReviewLabel(row.accepted)}`;
  });
  if (more) lines.push(`Earlier reports: ticket read section=reports before=${last.reportId}`);
  return ["<reportIndex>", ...lines, "</reportIndex>"].join("\n");
}

export function formatTicketBody({ body, todos, progress, reportIndex }: TicketContent): string {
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
  if (reportIndex) parts.push(formatReportIndex(reportIndex));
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
  scope: TicketNoticeScope,
): Promise<void> {
  await invalidateTicketInboxInTx(tx, ticketId, now, scope);
  for (const submission of await invalidateTicketReportsInTx(tx, ticketId, scope)) {
    tx.settleSubmission(submission, { status: "unanswered", reason: "invalidated" });
  }
}

export type TicketUpdateOptions = { readonly by: TicketCloser };

export async function updateTicket(
  harness: Harness,
  ticketId: string,
  input: UpdateTicketRequest,
  context: Context,
  options: TicketUpdateOptions = { by: "user" },
): Promise<Ticket> {
  const stored = await harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    if (checkCompletionRequest(ticket, input, options.by)) return detachTicket(ticket);
    assertExpectedRevision(`Ticket ${ticket.id}`, ticket, input.expectedRevision);
    const now = Date.now();
    const priorSpec = ticket.specVersion;
    const edits = editTicket(ticket, input, options.by);
    if (ticket.status === "done" && ticket.specVersion !== priorSpec)
      throw new ProjectError(
        "invalid_message",
        "Continue the Ticket before changing its accepted requirements.",
      );
    const statusEvents = await closeTicketInTx(tx, ticket, input, options.by, now);
    if (!edits.length && !statusEvents.length) return detachTicket(ticket);
    if (statusEvents.length)
      await withdrawTicketMessagesInTx(
        tx,
        ticket.id,
        now,
        input.conversationId !== undefined && input.run !== undefined
          ? { conversationId: input.conversationId, run: input.run }
          : "all",
      );
    if (ticket.specVersion !== priorSpec) {
      if (ticket.status === "running") await queueSpecChangesInTx(tx, ticket);
      await refreshQueuedReportSpecs(tx, ticket.id, ticket.specVersion);
    }
    bumpRevision(ticket, now);
    if (statusEvents.length && input.conversationId === undefined) {
      ticket.lastCloseRevision = ticket.revision;
      const last = latestDispatch(ticket);
      if (last) ticket.closedThrough = last.n;
    }
    await appendEvents(
      tx,
      [...edits, ...statusEvents].map((draft) => ticketEvent(ticket, draft, { revised: true })),
    );
    return detachTicket(ticket);
  }, context);
  return toTicket(stored);
}

async function queueSpecChangesInTx(tx: Tx, ticket: StoredTicket): Promise<void> {
  for (const worker of ticket.workers) {
    if (worker.status !== "running") continue;
    const id = worker.conversationId as ConversationId;
    const run = await tx.doc(WorkerRunDoc, id);
    if (run.pendingPrompt) continue;
    if ((await tx.doc(LiveDoc, id)).run || worker.activeTasks) run.pendingSpecChange = true;
  }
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
    await withdrawTicketMessagesInTx(tx, ticket.id, Date.now(), "deleted");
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

export async function requireWorkerTicketInTx(tx: Tx, conversationId: number) {
  const { tickets } = await tx.doc(TicketsDoc);
  const owner = findWorker(tickets, conversationId);
  if (!owner)
    throw new ProjectError("not_ticket_worker", "This conversation is not bound to a Ticket.");
  if (owner.worker.status !== "running")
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
    delete run.pendingSpecChange;
    return workerBriefInTx(tx, ticket, worker);
  }, context);
}

export type WorkerTicketUpdate = {
  readonly progress?: string;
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
    const run = await tx.doc(WorkerRunDoc, conversationId as ConversationId);
    const events = input.progress === undefined ? [] : setProgress(worker, input.progress);
    if (input.outcome !== undefined) run.outcome = input.outcome;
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

export const WorkerReply = defineSignal({
  name: "eevee.worker-reply",
  version: 1,
  schema: lit(true),
});

export async function workerSendMessage(
  api: ToolExecutionApi,
  message: string,
  context: Context,
): Promise<void> {
  const root = await api.conversation(ROOT_CONVERSATION_ID, context);
  if (!root) throw new ProjectError("not_ready", "Router is not available.");
  return api.commit(async (tx) => {
    const { ticket, worker } = await requireWorkerTicketInTx(tx, api.conversationId);
    const requestId = `eevee.ticket.message:${api.taskId}`;
    if (await tx.submissionByRequest(root.id, requestId)) return;
    const state = await tx.doc(WorkerRunDoc, api.conversationId);
    if (state.question)
      throw new ProjectError(
        "ticket_busy",
        "Wait for the pending reply before asking another question.",
      );
    state.question = { taskId: api.taskId };
    await admitNotice(tx, root, {
      data: {
        type: "ticket_message",
        ticketId: ticket.id,
        conversationId: worker.conversationId,
        run: worker.n,
      },
      content: workerMessagePrefix(ticket.id, worker.conversationId, worker.n) + message,
      requestId,
    });
  }, context);
}
