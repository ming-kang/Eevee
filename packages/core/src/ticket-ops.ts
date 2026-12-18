import type { Context } from "@earendil-works/chord/context";
import {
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
  formatEeveeRef,
  isClosedTicket,
  reportSpecLabel,
  StopTicketRequestSchema,
  type Ticket,
  type TicketContent,
  TicketId,
  type TicketResultsResponse,
  ticketPreview,
  type UpdateTicketRequest,
  UpdateTicketRequestSchema,
  validateWithSchema,
  WorkerId,
} from "@eevee/protocol";
import {
  nextSerialCounter,
  type StoredTicket,
  type StoredWorker,
  type TicketCloser,
  TicketDoc,
  TicketIndexDoc,
  TicketSubmissionsDoc,
  WorkerRunDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import {
  appendEvents,
  retireTicketStreamInTx,
  type TicketEventDraft,
  ticketEvent,
} from "./events.ts";
import { admitNotice, refreshQueuedReportSpecs } from "./notice.ts";
import { assertExpectedRevision, bumpRevision } from "./revision.ts";
import { completeTicketInTx, isCompletionReplay, pinDeliveredFiles } from "./ticket-acceptance.ts";
import { applyTodoList, editTicket, setProgress, ticketTitle } from "./ticket-edits.ts";
import { reportIndexInTx, TicketResultsDoc } from "./ticket-results.ts";
import { stopTicketInTx, withdrawTicketMessagesInTx } from "./ticket-stop.ts";
import {
  ACTIVE_TICKET_STATUSES,
  listStoredTickets,
  readStoredTicket,
  requireTicketInTx,
  retireTicket,
  setTicketStatus,
  workerInTx,
} from "./ticket-store.ts";
import { latestDispatch, toWorker, workerConversationId } from "./ticket-workers.ts";
import { SPEC_CHANGED_NOTE } from "./worker-input.ts";

type TicketHost = DocumentReader & {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
};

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
    reportIndex: await reportIndexInTx(tx, ticket, worker),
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
        reportWorkers: [...stored.acceptance.reportWorkers],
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

export async function listTickets(reader: DocumentReader, context: Context): Promise<Ticket[]> {
  return (await listStoredTickets(reader, context)).map(toTicket);
}

export async function readTicket(
  reader: DocumentReader,
  ticketId: TicketId,
  context: Context,
): Promise<Ticket> {
  return toTicket(await readStoredTicket(reader, ticketId, context));
}

async function createTicketInTx(
  tx: Tx,
  input: CreateTicketRequest,
  now = Date.now(),
): Promise<Ticket> {
  const title = ticketTitle(input.title);
  const profile = input.profile?.trim();
  const { todos, lastTodo } = applyTodoList(
    [],
    (input.todos ?? []).map((todo) => ({ text: todo.text, ...(todo.done ? { done: true } : {}) })),
    0,
  );
  const index = await tx.doc(TicketIndexDoc);
  const serial = nextSerialCounter(index.lastTicket, "Ticket");
  const id = TicketId.from(serial);
  const doc = await tx.doc(TicketDoc, id, null);
  if (doc.ticket !== undefined || index.ids.includes(id)) {
    throw new ProjectError(
      "invalid_action",
      `Ticket ${id} already exists; refusing to overwrite it.`,
    );
  }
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
    lastTodo,
  };
  index.lastTicket = serial;
  index.ids.push(id);
  doc.ticket = ticket;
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
    const label = row.description ?? row.workerTitle ?? `Worker ${row.workerId}`;
    const status = row.outcome === "blocked" ? " [blocked]" : "";
    const spec =
      ticket && row.specVersion !== undefined && ticket.specVersion !== row.specVersion
        ? ` · ${reportSpecLabel(row.specVersion, ticket.specVersion)}`
        : "";
    const history = row.dispatchNo <= priorWork ? " [history]" : "";
    const link = formatEeveeRef({ kind: "worker", workerId: row.workerId, view: "report" });
    return `${link}${status} ${escapeAttribute(label)} ${reportReviewLabel(row.accepted)}${history}${spec}`;
  });
  if (more) lines.push(`Earlier reports: report list before=${last.workerId}`);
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

type TicketUpdateOptions = {
  readonly by: TicketCloser;
  readonly workspaces?: readonly string[];
};

function ticketUpdate(input: UpdateTicketRequest, by: TicketCloser) {
  const schema = by === "user" ? StopTicketRequestSchema : UpdateTicketRequestSchema;
  const checked = validateWithSchema(schema, input);
  if (!checked.ok) return;
  const { value } = checked;
  return "status" in value ? value : { ...value, status: "edit" as const };
}

async function reopenTicketInTx(tx: Tx, ticket: StoredTicket): Promise<TicketEventDraft[]> {
  const from = ticket.status;
  if (!isClosedTicket(ticket))
    throw new ProjectError(
      "invalid_message",
      "Only a completed or stopped Ticket can be reopened.",
    );
  await setTicketStatus(tx, ticket, "draft");
  delete ticket.acceptance;
  delete ticket.wholeStopRequested;
  return [{ type: "ticket.status", data: { from, to: "draft" } }];
}

export async function updateTicket(
  harness: Harness,
  ticketId: TicketId,
  input: UpdateTicketRequest,
  context: Context,
  options: TicketUpdateOptions,
): Promise<Ticket> {
  const request = ticketUpdate(input, options.by);
  const update =
    request?.status === "done"
      ? await pinDeliveredFiles(request, options.workspaces ?? [])
      : request;
  return harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    if (!update)
      throw new ProjectError(
        "invalid_message",
        "Edit, reopen, stop or accept a Ticket separately.",
      );
    if (update.status === "done" && isCompletionReplay(ticket, update)) return toTicket(ticket);
    assertExpectedRevision(`Ticket ${ticket.id}`, ticket, update.expectedRevision);
    const now = Date.now();
    let events: TicketEventDraft[];
    switch (update.status) {
      case "draft":
        events = await reopenTicketInTx(tx, ticket);
        break;
      case "done":
        events = await completeTicketInTx(tx, ticket, update, now);
        await withdrawTicketMessagesInTx(tx, ticket.id, now, "all");
        break;
      case "stopped":
        events = await stopTicketInTx(
          tx,
          ticket,
          "allWorkers" in update ? "all" : update,
          options.by,
          now,
        );
        break;
      case "edit": {
        const priorSpec = ticket.specVersion;
        events = editTicket(ticket, update);
        if (ticket.specVersion !== priorSpec) {
          if (isClosedTicket(ticket))
            throw new ProjectError(
              "invalid_message",
              "Reopen the Ticket before changing its requirements.",
            );
          if (ticket.status === "running") await queueSpecChangesInTx(tx, ticket);
          await refreshQueuedReportSpecs(tx, ticket.id, ticket.specVersion);
        }
        break;
      }
    }
    if (!events.length) return toTicket(ticket);
    bumpRevision(ticket, now);
    const closed = update.status === "done" || "allWorkers" in update;
    if (closed) ticket.lastCloseRevision = ticket.revision;
    if (closed || update.status === "draft") {
      const last = latestDispatch(ticket);
      if (last) ticket.closedThrough = last.dispatchNo;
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
    const id = workerConversationId(worker.id);
    const run = await tx.doc(WorkerRunDoc, id);
    if (run.execution.kind === "queued") continue;
    if ((await tx.doc(LiveDoc, id)).run || worker.activeTasks) run.pendingSpecChange = true;
  }
}

export function deleteTicket(
  host: TicketHost,
  ticketId: TicketId,
  context: Context,
  input: DeleteRequest = {},
): Promise<TicketId> {
  return host.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    const { id } = ticket;
    assertExpectedRevision(`Ticket ${id}`, ticket, input.expectedRevision);
    if (ACTIVE_TICKET_STATUSES.has(ticket.status)) {
      throw new ProjectError("ticket_busy", `Ticket ${id} is ${ticket.status}; stop it first.`);
    }
    if (ticket.activeTasks > 0) {
      throw new ProjectError("ticket_busy", `Stop background tasks before deleting Ticket ${id}.`);
    }
    await withdrawTicketMessagesInTx(tx, ticket.id, Date.now(), "deleted");
    await retireTicket(tx, ticket);
    await tx.retireDoc(TicketResultsDoc, id);
    await tx.retireDoc(TicketSubmissionsDoc, id);
    await retireTicketStreamInTx(tx, id);
    await appendEvents(tx, [{ type: "ticket.deleted", data: { ticketId: id } }]);
    return id;
  }, context);
}

export async function markTicketSeen(
  host: TicketHost,
  ticketId: TicketId,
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
  const owner = await workerInTx(tx, WorkerId.from(conversationId));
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
  api: Pick<ToolExecutionApi, "conversationId" | "commit">,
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
    if (state.execution.kind === "waiting" || state.resumeTaskId !== undefined)
      throw new ProjectError(
        "ticket_busy",
        "Wait for the pending reply before asking another question.",
      );
    state.execution = { kind: "waiting", taskId: api.taskId, text: message };
    worker.phase = "waiting";
    await appendEvents(tx, [ticketEvent(ticket, { type: "run.waiting", worker, data: {} })]);
    await admitNotice(tx, root, {
      data: {
        type: "ticket_message",
        body: message,
        ticketId: ticket.id,
        workerId: worker.id,
        dispatchNo: worker.dispatchNo,
      },
      content: `Worker ${worker.id} on Ticket ${ticket.id}:\n\n${message}`,
      requestId,
    });
  }, context);
}
