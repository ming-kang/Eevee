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
  type Actor,
  isClosedTicket,
  type Ticket,
  type TicketId,
  TicketId as TicketIdValue,
  type TicketTextEditRequest,
  ticketTitle,
  WorkerId,
} from "@eevee/protocol";
import {
  nextSerialCounter,
  type StoredTicket,
  TicketDispatchesDoc,
  TicketDoc,
  TicketIndexDoc,
  WorkerRunDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { EventDraft } from "./events.ts";
import { TicketEventsDoc } from "./events.ts";
import { admitNotice, ticketUpdateNotice, withdrawTicketNoticesInTx } from "./notice.ts";
import { nextRevision } from "./revision.ts";
import {
  closeTicketInTx,
  closeWorkerInTx,
  openTicketInTx,
  withdrawTicketMessagesInTx,
} from "./ticket-closure.ts";
import { editTicketInTx } from "./ticket-edits.ts";
import {
  listStoredTickets,
  readStoredTicket,
  recordTicketRevision,
  requireTicketInTx,
  retireTicket,
  workerInTx,
} from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import { readWorkerActivities, toTicket, workerActivitiesInTx } from "./views.ts";

type TicketHost = DocumentReader & {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
};

export type CreateTicketInput = {
  readonly content: string;
  readonly profile?: string;
};

const escapeAttribute = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

export function formatTicketBrief(ticket: Pick<StoredTicket, "id" | "content">): string {
  const title = ticketTitle(ticket.content) || "Ticket";
  return `<ticket id="${ticket.id}" title="${escapeAttribute(title)}">\n${ticket.content.trim()}\n</ticket>`;
}

export function workerBrief(ticket: StoredTicket) {
  return { content: ticket.content, text: formatTicketBrief(ticket) };
}

export async function listTickets(reader: DocumentReader, context: Context): Promise<Ticket[]> {
  const stored = await listStoredTickets(reader, context);
  return Promise.all(
    stored.map(async (ticket) =>
      toTicket(ticket, await readWorkerActivities(reader, ticket, context)),
    ),
  );
}

export async function readTicket(
  reader: DocumentReader,
  ticketId: TicketId,
  context: Context,
): Promise<Ticket> {
  const stored = await readStoredTicket(reader, ticketId, context);
  return toTicket(stored, await readWorkerActivities(reader, stored, context));
}

async function createTicketInTx(
  tx: Tx,
  input: CreateTicketInput,
  now = Date.now(),
): Promise<StoredTicket> {
  if (typeof input.content !== "string" || !input.content.trim())
    throw new ProjectError("invalid_request", "Ticket content must be non-empty Markdown.");
  const profile = input.profile?.trim();
  const index = await tx.doc(TicketIndexDoc);
  const serial = nextSerialCounter(index.lastTicket, "Ticket");
  const id = TicketIdValue.from(serial);
  const doc = await tx.doc(TicketDoc, id, null);
  if (doc.ticket !== undefined) {
    throw new ProjectError(
      "internal_error",
      `Ticket ${id} already exists; refusing to overwrite it.`,
    );
  }
  const ticket: StoredTicket = {
    id,
    content: input.content,
    workers: [],
    ...(profile ? { profile } : {}),
    activeTasks: 0,
    failedTasks: 0,
    createdAt: now,
    updatedAt: now,
    revision: 0,
  };
  index.lastTicket = serial;
  index.openIds.push(id);
  await recordTicketRevision(
    tx,
    ticket,
    [{ type: "ticket.created", data: {} }],
    nextRevision(ticket, now),
  );
  doc.ticket = ticket;
  return ticket;
}

export async function createTicket(
  host: TicketHost,
  input: CreateTicketInput,
  context: Context,
): Promise<Ticket> {
  return host.commit(async (tx) => toTicket(await createTicketInTx(tx, input)), context);
}

export async function openTicket(
  host: TicketHost,
  ticketId: TicketId,
  by: Actor,
  context: Context,
): Promise<Ticket> {
  return host.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    const events = await openTicketInTx(tx, ticket, by);
    await recordTicketRevision(tx, ticket, events);
    return toTicket(ticket, await workerActivitiesInTx(tx, ticket));
  }, context);
}

export async function editTicket(
  host: TicketHost,
  ticketId: TicketId,
  input: TicketTextEditRequest,
  context: Context,
): Promise<Ticket> {
  return host.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    const events = await editTicketInTx(tx, ticket, input);
    await recordTicketRevision(tx, ticket, events);
    return toTicket(ticket, await workerActivitiesInTx(tx, ticket));
  }, context);
}

export async function closeTicket(
  harness: Harness,
  ticketId: TicketId,
  by: Actor,
  context: Context,
): Promise<Ticket> {
  const root =
    by === "user" ? await harness.conversation(ROOT_CONVERSATION_ID, context) : undefined;
  const result = await harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    if (isClosedTicket(ticket)) {
      return {
        ticket: toTicket(ticket, await workerActivitiesInTx(tx, ticket)),
        closedNow: false,
        revision: ticket.revision,
      };
    }
    const events = await closeTicketInTx(tx, ticket, by, Date.now());
    await recordTicketRevision(tx, ticket, events);
    await withdrawTicketMessagesInTx(tx, ticket.id, Date.now(), "all");
    return {
      ticket: toTicket(ticket, await workerActivitiesInTx(tx, ticket)),
      closedNow: true,
      revision: ticket.revision,
    };
  }, context);
  if (result.closedNow && root) {
    const body = `User closed Ticket ${ticketId}. Do not reopen it unless the user asks.`;
    await harness.commit(
      (tx) =>
        admitNotice(tx, root, {
          ...ticketUpdateNotice(ticketId, body),
          requestId: `eevee.ticket-update:close:${ticketId}:${result.revision}`,
        }),
      context,
    );
  }
  return result.ticket;
}

export async function closeWorker(
  harness: Harness,
  workerId: WorkerId,
  by: Actor,
  context: Context,
  expectedTicketId?: TicketId,
): Promise<Ticket> {
  const root =
    by === "user" ? await harness.conversation(ROOT_CONVERSATION_ID, context) : undefined;
  const result = await harness.commit(async (tx) => {
    const owner = await workerInTx(tx, workerId);
    if (!owner || (expectedTicketId !== undefined && owner.ticket.id !== expectedTicketId)) {
      throw new ProjectError("ticket_not_found", `Unknown Worker ${workerId}.`);
    }
    const { ticket, worker } = owner;
    const closed = await closeWorkerInTx(tx, worker, by, Date.now());
    if (closed.closedNow) await recordTicketRevision(tx, ticket, closed.events);
    if (closed.closedNow && by === "router")
      await withdrawTicketNoticesInTx(tx, ticket.id, { workerId: worker.id });
    return {
      ticket: toTicket(ticket, await workerActivitiesInTx(tx, ticket)),
      ticketId: ticket.id,
      closedNow: closed.closedNow,
      revision: ticket.revision,
    };
  }, context);
  if (result.closedNow) {
    if (by === "user" && root) {
      const body = `User closed Worker ${workerId} on ${result.ticketId} from the Board. Do not restart or reopen it unless the user asks.`;
      await harness.commit(
        (tx) =>
          admitNotice(tx, root, {
            ...ticketUpdateNotice(result.ticketId, body),
            requestId: `eevee.ticket-update:close-worker:${workerId}:${result.revision}`,
          }),
        context,
      );
    }
  }
  return result.ticket;
}

export async function deleteTicket(
  host: TicketHost,
  ticketId: TicketId,
  context: Context,
): Promise<TicketId> {
  return host.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    const { id } = ticket;
    for (const worker of ticket.workers) {
      const conversationId = workerConversationId(worker.id);
      const state = await tx.doc(WorkerRunDoc, conversationId);
      const live = await tx.doc(LiveDoc, conversationId);
      if (state.queue !== undefined || state.runStartedAt !== undefined || live.run !== undefined)
        throw new ProjectError(
          "ticket_busy",
          `Close Workers and wait for active runs to stop before deleting Ticket ${id} (open Worker ${worker.id}).`,
        );
    }
    await withdrawTicketMessagesInTx(tx, ticket.id, Date.now(), "all");
    await retireTicket(tx, ticket);
    await tx.retireDoc(TicketDispatchesDoc, id);
    await tx.retireDoc(TicketEventsDoc, id);
    return id;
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
    const owner = await workerInTx(tx, WorkerId.from(api.conversationId));
    if (!owner || owner.worker.closedAt !== undefined)
      throw new ProjectError("invalid_request", "This Worker is closed or not bound to a Ticket.");
    const { ticket, worker } = owner;
    const requestId = `eevee.ticket.message:${api.taskId}`;
    if (await tx.submissionByRequest(root.id, requestId)) return;
    const state = await tx.doc(WorkerRunDoc, api.conversationId);
    if (state.question || state.resumeTaskId !== undefined)
      throw new ProjectError(
        "ticket_busy",
        "Wait for the pending reply before asking another question.",
      );
    state.question = { taskId: api.taskId, text: message };
    await admitNotice(tx, root, {
      data: {
        type: "ticket_message",
        body: message,
        ticketId: ticket.id,
        workerId: worker.id,
      },
      content: `[Worker question: ${worker.id} on ${ticket.id} · waiting for reply via worker send] ${worker.title}\n\n${message}`,
      requestId,
    });
    const events: EventDraft[] = [{ type: "run.waiting", worker, data: {} }];
    await recordTicketRevision(tx, ticket, events);
  }, context);
}
