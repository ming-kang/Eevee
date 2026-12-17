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
} from "@earendil-works/pi-durable";
import { lit } from "@earendil-works/pi-schema";
import {
  type CreateTicketRequest,
  type DeleteRequest,
  isClosedTicket,
  reportSpecLabel,
  StopTicketRequestSchema,
  type Ticket,
  type TicketContent,
  type TicketId,
  type TicketResultsResponse,
  type TicketStatus,
  ticketPreview,
  type UpdateTicketRequest,
  UpdateTicketRequestSchema,
  validateWithSchema,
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
import {
  admitNotice,
  invalidateTicketReportsInTx,
  refreshQueuedReportSpecs,
  type TicketNoticeScope,
} from "./notice.ts";
import { invalidateTicketQuestionsInTx } from "./question-ops.ts";
import { assertExpectedRevision, bumpRevision } from "./revision.ts";
import { completeTicketInTx, isCompletionReplay, pinDeliveredFiles } from "./ticket-acceptance.ts";
import { applyTodoList, editTicket, setProgress, ticketTitle } from "./ticket-edits.ts";
import { reportIndexInTx, TicketResultsDoc } from "./ticket-results.ts";
import { type StopTarget, stopTicketInTx } from "./ticket-stop.ts";
import { findWorker, latestDispatch, toWorker } from "./ticket-workers.ts";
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
  return {
    id: stored.id,
    specVersion: stored.specVersion,
    ...(stored.closedThrough !== undefined && { closedThrough: stored.closedThrough }),
    ...(stored.acceptance && {
      acceptance: {
        ...stored.acceptance,
        runs: [...stored.acceptance.runs],
        ...(stored.acceptance.artifacts && {
          artifacts: stored.acceptance.artifacts.map((item) => ({ ...item })),
        }),
      },
    }),
    ...ticketContent(stored),
    ...(stored.profile === undefined ? {} : { profile: stored.profile }),
    status: stored.status,
    workers: stored.workers.map(toWorker),
    activeTasks: stored.activeTasks,
    failedTasks: stored.failedTasks,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    revision: stored.revision,
  };
}

export async function listStoredTickets(
  reader: DocumentReader,
  context: Context,
): Promise<StoredTicket[]> {
  return (await reader.snapshot(TicketsDoc, context))?.tickets ?? [];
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

export function formatReportIndex(
  { results, more }: TicketResultsResponse,
  ticket?: Pick<Ticket, "specVersion" | "closedThrough" | "status">,
): string {
  const last = results.at(-1);
  if (!last) return "";
  const priorWork = ticket && !isClosedTicket(ticket) ? (ticket.closedThrough ?? 0) : 0;
  const lines = results.map((row) => {
    const label = row.description ?? row.workerTitle ?? `Worker ${row.conversationId}`;
    const status = row.outcome === "blocked" ? " [blocked]" : "";
    const spec =
      ticket && row.specVersion !== undefined && ticket.specVersion !== row.specVersion
        ? ` · ${reportSpecLabel(row.specVersion, ticket.specVersion)}`
        : "";
    const history = row.run <= priorWork ? " [history]" : "";
    return `${row.reportId}${status} ${escapeAttribute(label)} ${reportReviewLabel(row.accepted)}${history}${spec}`;
  });
  if (more) lines.push(`Earlier reports: report list before=${last.reportId}`);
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
  await invalidateTicketQuestionsInTx(tx, ticketId, now, scope);
  for (const submission of await invalidateTicketReportsInTx(tx, ticketId, scope)) {
    tx.settleSubmission(submission, { status: "unanswered", reason: "invalidated" });
  }
}

export type TicketUpdateOptions = {
  readonly by: TicketCloser;
  readonly workspaces?: readonly string[];
};

export async function updateTicket(
  harness: Harness,
  ticketId: string,
  input: UpdateTicketRequest,
  context: Context,
  options: TicketUpdateOptions,
): Promise<Ticket> {
  const files =
    "status" in input &&
    input.status === "done" &&
    validateWithSchema(UpdateTicketRequestSchema, input).ok
      ? await pinDeliveredFiles(input.acceptance, options.workspaces ?? [])
      : new Map();
  return harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    if (
      !validateWithSchema(
        options.by === "user" ? StopTicketRequestSchema : UpdateTicketRequestSchema,
        input,
      ).ok
    )
      throw new ProjectError(
        "invalid_message",
        "Edit, reopen, stop or accept a Ticket separately.",
      );
    const { by } = options;
    const complete = "status" in input && input.status === "done";
    if (complete && isCompletionReplay(ticket, input, files)) return toTicket(ticket);
    assertExpectedRevision(`Ticket ${ticket.id}`, ticket, input.expectedRevision);
    const now = Date.now();
    const priorSpec = ticket.specVersion;
    let events: TicketEventDraft[];
    let closed: StopTarget | undefined;
    if ("status" in input && input.status === "draft") {
      const from = ticket.status;
      if (!isClosedTicket(ticket))
        throw new ProjectError(
          "invalid_message",
          "Only a completed or stopped Ticket can be reopened.",
        );
      const last = latestDispatch(ticket);
      if (last) ticket.closedThrough = last.n;
      ticket.status = "draft";
      delete ticket.acceptance;
      delete ticket.wholeStopRequested;
      events = [{ type: "ticket.status", data: { from, to: "draft" } }];
    } else if (complete) {
      events = await completeTicketInTx(tx, ticket, input, now, files);
      closed = "all";
    } else if ("status" in input && input.status === "stopped") {
      const target =
        "allWorkers" in input ? "all" : { conversationId: input.conversationId, run: input.run };
      events = await stopTicketInTx(tx, ticket, target, by, now);
      if (events.length) closed = target;
    } else {
      events = editTicket(ticket, input);
      if (isClosedTicket(ticket) && ticket.specVersion !== priorSpec)
        throw new ProjectError(
          "invalid_message",
          "Reopen the Ticket before changing its requirements.",
        );
    }
    if (!events.length) return toTicket(ticket);
    if (closed !== undefined) await withdrawTicketMessagesInTx(tx, ticket.id, now, closed);
    if (ticket.specVersion !== priorSpec) {
      if (ticket.status === "running") await queueSpecChangesInTx(tx, ticket);
      await refreshQueuedReportSpecs(tx, ticket.id, ticket.specVersion);
    }
    bumpRevision(ticket, now);
    if (closed === "all") {
      ticket.lastCloseRevision = ticket.revision;
      const last = latestDispatch(ticket);
      if (last) ticket.closedThrough = last.n;
    }
    await appendEvents(
      tx,
      events.map((draft) => ticketEvent(ticket, draft, { revised: true })),
    );
    return toTicket(ticket);
  }, context);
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
  return host.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    if (ticket.failedTasks > 0) {
      ticket.failedTasks = 0;
      await appendEvents(tx, [ticketEvent(ticket, { type: "ticket.seen", data: {} })]);
    }
    return toTicket(ticket);
  }, context);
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

export function workerReadTicket(api: ToolExecutionApi, context: Context): Promise<TicketContent> {
  return api.commit(async (tx) => {
    const { ticket, worker } = await requireWorkerTicketInTx(tx, api.conversationId);
    const run = await tx.doc(WorkerRunDoc, api.conversationId);
    run.specVersionRead = ticket.specVersion;
    delete run.pendingSpecChange;
    return workerBriefInTx(tx, ticket, worker);
  }, context);
}

export type WorkerTicketUpdate = { progress: string } | { outcome: "done" | "blocked" };

export function workerUpdateTicket(
  api: ToolExecutionApi,
  input: WorkerTicketUpdate,
  context: Context,
): Promise<string[]> {
  return api.commit(async (tx) => {
    const { ticket, worker } = await requireWorkerTicketInTx(tx, api.conversationId);
    if ("outcome" in input) {
      const run = await tx.doc(WorkerRunDoc, api.conversationId);
      run.outcome = input.outcome;
    } else {
      const events = setProgress(worker, input.progress);
      if (events.length > 0) {
        bumpRevision(ticket);
        await appendEvents(
          tx,
          events.map((draft) => ticketEvent(ticket, draft, { revised: true })),
        );
      }
    }
    return ticket.todos.filter((todo) => !todo.done).map((todo) => todo.id);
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
    state.question = { taskId: api.taskId, text: message };
    worker.phase = "waiting";
    await appendEvents(tx, [ticketEvent(ticket, { type: "run.waiting", worker, data: {} })]);
    await admitNotice(tx, root, {
      data: {
        type: "ticket_message",
        body: message,
        ticketId: ticket.id,
        conversationId: worker.conversationId,
        run: worker.n,
      },
      content: `Worker ${worker.conversationId} on Ticket ${ticket.id}:\n\n${message}`,
      requestId,
    });
  }, context);
}
