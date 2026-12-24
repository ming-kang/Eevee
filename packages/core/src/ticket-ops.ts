import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
  type DocumentReader,
  defineSignal,
  type Harness,
  ROOT_CONVERSATION_ID,
  type ToolExecutionApi,
  type Tx,
} from "@earendil-works/pi-durable";
import { lit } from "@earendil-works/pi-schema";
import {
  type CreateTicketRequest,
  CreateTicketRequestSchema,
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
  RouterDispatchEntry,
  type StoredTicket,
  type StoredWorker,
  type TicketCloser,
  TicketDoc,
  TicketIndexDoc,
  TicketSubmissionsDoc,
  WorkerRunDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { appendEvents, retireTicketStreamInTx } from "./events.ts";
import { admitNotice } from "./notice.ts";
import { nextRevision } from "./revision.ts";
import { findReceipt, retainReceipts } from "./submissions.ts";
import { completeTicketInTx, isCompletionReplay, pinDeliveredFiles } from "./ticket-acceptance.ts";
import { reopenTicketInTx, stopTicketInTx, withdrawTicketMessagesInTx } from "./ticket-closure.ts";
import { applyTodoList, editTicketInTx, setProgress, ticketTitle } from "./ticket-edits.ts";
import { reportIndexInTx, TicketResultsDoc } from "./ticket-results.ts";
import {
  ACTIVE_TICKET_STATUSES,
  assertTicketRevision,
  indexedTicketIds,
  listStoredTickets,
  readStoredTicket,
  recordTicketActivity,
  recordTicketRevision,
  requireTicketInTx,
  retireTicket,
  setTicketAside,
  type TicketRevisionEvent,
  workerInTx,
} from "./ticket-store.ts";
import { ticketContent, toTicket } from "./views.ts";
import type { WorkerLauncher, WorkerLaunchPlan } from "./worker-launcher.ts";
import { deliverWorkerInput, normalizeStartTarget, startWorker } from "./worker-start.ts";

type TicketHost = DocumentReader & {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
};

export type TicketCreateOptions = {
  readonly launcher?: WorkerLauncher;
  readonly callId?: string;
  readonly taskId?: number;
};

const escapeAttribute = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

export async function workerBriefInTx(tx: Tx, ticket: StoredTicket, worker: StoredWorker) {
  const reportIndex = await reportIndexInTx(tx, ticket, worker);
  const content = ticketContent(ticket, worker);
  return {
    ticket: { ...content, reportIndex },
    text: formatTicketBrief(content, formatReportIndex(reportIndex, ticket)),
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
): Promise<StoredTicket> {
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
  if (doc.ticket !== undefined || indexedTicketIds(index).includes(id)) {
    throw new ProjectError(
      "internal_error",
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
    revision: 0,
    specVersion: 1,
    lastTodo,
  };
  index.lastTicket = serial;
  index.openIds.push(id);
  const preview = ticketPreview(ticket.body);
  await recordTicketRevision(
    tx,
    ticket,
    [
      {
        type: "ticket.created",
        data: {
          title,
          specVersion: ticket.specVersion,
          todos,
          ...(ticket.profile && { profile: ticket.profile }),
          ...(preview === undefined ? {} : { preview }),
        },
      },
    ],
    nextRevision(ticket, now),
  );
  return ticket;
}

export async function createTicket(
  host: TicketHost,
  input: CreateTicketRequest,
  context: Context,
  options: TicketCreateOptions = {},
): Promise<Ticket> {
  if (!validateWithSchema(CreateTicketRequestSchema, input).ok)
    throw new ProjectError("invalid_request", "Invalid Ticket create fields or assignments.");
  const assignments = (input.assignments ?? []).map((item) => {
    const target = normalizeStartTarget({
      kind: "start",
      title: item.title,
      ...(item.profile !== undefined ? { profile: item.profile } : {}),
      ...(item.history !== undefined ? { history: item.history } : {}),
    });
    if (!item.prompt.trim())
      throw new ProjectError("invalid_request", "Worker prompt must not be empty.");
    return { target, prompt: item.prompt };
  });
  const profile = input.profile?.trim();
  const request =
    options.taskId === undefined
      ? undefined
      : {
          requestId: `router-create/${options.taskId}`,
          fingerprint: createHash("sha256")
            .update(
              JSON.stringify([
                input.title.trim(),
                input.body ?? "",
                input.todos ?? [],
                profile,
                assignments,
              ]),
            )
            .digest("hex"),
        };
  if (request && assignments.length) {
    const index = await host.snapshot(TicketIndexDoc, context);
    const replay = findReceipt(index?.createReceipts ?? [], request);
    if (replay) return readTicket(host, replay.ticketId, context);
  }
  const plans: WorkerLaunchPlan[] = [];
  for (const { target } of assignments) {
    if (!options.launcher)
      throw new ProjectError("invalid_request", "A Worker launcher is required for assignments.");
    plans.push(await options.launcher.planStart({ profile: target.profile ?? profile }));
  }
  return host.commit(async (tx) => {
    const index = await tx.doc(TicketIndexDoc);
    const previous = request && findReceipt(index.createReceipts ?? [], request);
    if (previous) return toTicket(await requireTicketInTx(tx, previous.ticketId));
    const ticket = await createTicketInTx(tx, input);
    if (assignments.length > 0) {
      const now = Date.now();
      const events: TicketRevisionEvent[] = [];
      for (const [position, { target, prompt }] of assignments.entries()) {
        const plan = plans[position];
        if (!plan) throw new ProjectError("internal_error", "Missing Worker launch plan.");
        const from = ticket.status;
        const worker = await startWorker(tx, ticket, target, plan, now);
        await deliverWorkerInput(tx, worker, undefined, ticket.specVersion, prompt);
        events.push({
          type: "ticket.status",
          worker,
          data: { from, to: "running", workerTitle: worker.title },
        });
        if (options.callId !== undefined)
          await tx.appendEntry(RouterDispatchEntry, ROOT_CONVERSATION_ID, {
            data: {
              callId: options.callId,
              ticketId: ticket.id,
              workerId: worker.id,
              dispatchNo: worker.dispatchNo,
              text: prompt,
              at: now,
            },
          });
      }
      await recordTicketRevision(tx, ticket, events, nextRevision(ticket, now));
    }
    (await tx.doc(TicketDoc, ticket.id, null)).ticket = ticket;
    if (request)
      index.createReceipts = retainReceipts(index.createReceipts, {
        ...request,
        ticketId: ticket.id,
        createdAt: ticket.createdAt,
      });
    return toTicket(ticket);
  }, context);
}

export function formatReportIndex(
  { results, more }: TicketResultsResponse,
  ticket: Pick<Ticket, "specVersion" | "closedThrough" | "status">,
): string {
  const last = results.at(-1);
  if (!last) return "";
  const priorWork = !isClosedTicket(ticket) ? (ticket.closedThrough ?? 0) : 0;
  const lines = results.map((row) => {
    const label = row.description ?? row.workerTitle ?? `Worker ${row.workerId}`;
    const spec =
      row.specVersion !== undefined && ticket.specVersion !== row.specVersion
        ? ` · ${reportSpecLabel(row.specVersion, ticket.specVersion)}`
        : "";
    const history = row.dispatchNo <= priorWork ? " [history]" : "";
    const link = formatEeveeRef({ kind: "worker", workerId: row.workerId, view: "report" });
    return `${link} ${escapeAttribute(label)}${history}${spec}`;
  });
  if (more) lines.push(`Earlier reports: report list before=${last.workerId}`);
  return ["<reportIndex>", ...lines, "</reportIndex>"].join("\n");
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

export function formatTicketBrief(ticket: TicketContent, reportIndex = ""): string {
  return [
    `<ticket title="${escapeAttribute(ticket.title)}">`,
    [formatTicketBody(ticket), reportIndex].filter(Boolean).join("\n\n"),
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
        "invalid_request",
        "Edit, reopen, stop or accept a Ticket separately.",
      );
    if (update.status === "done" && isCompletionReplay(ticket, update)) return toTicket(ticket);
    assertTicketRevision(ticket, update.expectedRevision);
    const next = nextRevision(ticket);
    let events: TicketRevisionEvent[];
    switch (update.status) {
      case "draft":
        events = await reopenTicketInTx(tx, ticket);
        break;
      case "done":
        events = await completeTicketInTx(tx, ticket, update, next);
        break;
      case "stopped":
        events = await stopTicketInTx(tx, ticket, update, options.by, next);
        break;
      case "edit":
        events = await editTicketInTx(tx, ticket, update);
        break;
    }
    await recordTicketRevision(tx, ticket, events, next);
    return toTicket(ticket);
  }, context);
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
    assertTicketRevision(ticket, input.expectedRevision);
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
      await recordTicketActivity(tx, ticket.id, { type: "ticket.seen", data: {} });
    }
    return toTicket(ticket);
  }, context);
}

export async function updateTicketAside(
  host: TicketHost,
  ticketId: TicketId,
  aside: boolean,
  context: Context,
): Promise<Ticket> {
  return host.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    await setTicketAside(tx, ticket, aside);
    return toTicket(ticket);
  }, context);
}

export async function requireWorkerTicketInTx(tx: Tx, conversationId: number) {
  const owner = await workerInTx(tx, WorkerId.from(conversationId));
  if (!owner)
    throw new ProjectError("invalid_request", "This conversation is not bound to a Ticket.");
  if (owner.worker.status !== "running")
    throw new ProjectError("ticket_busy", "This Worker is no longer running.");
  return owner;
}

export function workerReadTicket(api: ToolExecutionApi, context: Context) {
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
      await recordTicketRevision(tx, ticket, setProgress(worker, input.progress));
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
    await recordTicketActivity(tx, ticket.id, { type: "run.waiting", worker, data: {} });
    await admitNotice(tx, root, {
      data: {
        type: "ticket_message",
        body: message,
        ticketId: ticket.id,
        workerId: worker.id,
        dispatchNo: worker.dispatchNo,
      },
      content: `[Worker question: ${worker.id} on ${ticket.id} · waiting for reply via worker send]\n\n${message}`,
      requestId,
    });
  }, context);
}
