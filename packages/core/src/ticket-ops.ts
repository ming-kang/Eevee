import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationHandle,
  type ConversationId,
  type DocumentReader,
  defineSignal,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { str } from "@earendil-works/pi-schema";
import { pendingTasksInTx } from "@eevee/agent";
import {
  type Actor,
  type CloseWorkerResponse,
  type Ticket,
  type TicketId,
  TicketId as TicketIdValue,
  type TicketTextEditRequest,
  ticketTitle,
  type WorkerId,
} from "@eevee/protocol";
import {
  nextSerialCounter,
  type StoredTicket,
  TicketDoc,
  TicketIndexDoc,
  WorkerRunDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { recordUserTicketFactInTx } from "./notice.ts";
import { invalidateTicketQuestionsInTx } from "./question-ops.ts";
import { readTicketTaskCounts, ticketTaskCountsInTx } from "./task-events.ts";
import { TicketAnchorTask } from "./ticket-anchor.ts";
import { closeTicketInTx, closeWorkerInTx, openTicketInTx } from "./ticket-closure.ts";
import { editTicketInTx } from "./ticket-edits.ts";
import {
  listStoredTickets,
  readStoredTicket,
  requireTicketInTx,
  retireTicket,
  touchTicket,
  workerInTx,
} from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import { readWorkerActivities, toTicket, workerActivitiesInTx } from "./views.ts";
import type { WorkerCleanupTask } from "./worker-cleanup.ts";

type TicketHost = DocumentReader & {
  conversation(id: ConversationId, context: Context): Promise<ConversationHandle | undefined>;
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

export function ticketBriefTitle({ content }: Pick<StoredTicket, "content">): string {
  return ticketTitle(content) || "Ticket";
}

export function formatTicketBrief(ticket: Pick<StoredTicket, "id" | "content">): string {
  const title = ticketBriefTitle(ticket);
  return `<ticket id="${ticket.id}" title="${escapeAttribute(title)}">\n${ticket.content.trim()}\n</ticket>`;
}

export async function listTickets(reader: DocumentReader, context: Context): Promise<Ticket[]> {
  const stored = await listStoredTickets(reader, context);
  return Promise.all(
    stored.map(async (ticket) =>
      toTicket(
        ticket,
        await readWorkerActivities(reader, ticket, context),
        await readTicketTaskCounts(reader, ticket, context),
      ),
    ),
  );
}

export async function readTicket(
  reader: DocumentReader,
  ticketId: TicketId,
  context: Context,
): Promise<Ticket> {
  const stored = await readStoredTicket(reader, ticketId, context);
  return toTicket(
    stored,
    await readWorkerActivities(reader, stored, context),
    await readTicketTaskCounts(reader, stored, context),
  );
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
  const anchorTaskId = await tx.createTask(
    TicketAnchorTask,
    { ticketId: id },
    {
      ownership: { kind: "conversation" },
      conversationId: ROOT_CONVERSATION_ID,
      background: true,
    },
  );
  const ticket: StoredTicket = {
    id,
    anchorTaskId,
    content: input.content,
    workers: [],
    ...(profile ? { profile } : {}),
    createdAt: now,
    updatedAt: now,
  };
  index.lastTicket = serial;
  index.openIds.push(id);
  doc.ticket = ticket;
  return ticket;
}

export async function createTicket(
  host: TicketHost,
  input: CreateTicketInput,
  context: Context,
): Promise<Ticket> {
  return host.commit(
    async (tx) =>
      toTicket(await createTicketInTx(tx, input), undefined, {
        activeTasks: 0,
        failedTasks: 0,
      }),
    context,
  );
}

async function requireRootHandle(host: TicketHost, context: Context): Promise<ConversationHandle> {
  const root = await host.conversation(ROOT_CONVERSATION_ID, context);
  if (!root) throw new ProjectError("not_ready", "Router is not available.");
  return root;
}

export async function openTicket(
  host: TicketHost,
  ticketId: TicketId,
  by: Actor,
  context: Context,
): Promise<Ticket> {
  const root = by === "user" ? await requireRootHandle(host, context) : undefined;
  return host.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    const changed = await openTicketInTx(tx, ticket);
    if (changed) {
      touchTicket(ticket);
      if (root)
        await recordUserTicketFactInTx(tx, root, {
          ticketId: ticket.id,
          body: `User reopened Ticket ${ticketId}. This alone does not ask for new work.`,
        });
    }
    return toTicket(
      ticket,
      await workerActivitiesInTx(tx, ticket),
      await ticketTaskCountsInTx(tx, ticket),
    );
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
    if (editTicketInTx(ticket, input)) touchTicket(ticket);
    return toTicket(
      ticket,
      await workerActivitiesInTx(tx, ticket),
      await ticketTaskCountsInTx(tx, ticket),
    );
  }, context);
}

export async function closeTicket(
  host: TicketHost,
  ticketId: TicketId,
  by: Actor,
  context: Context,
): Promise<Ticket> {
  const root = by === "user" ? await requireRootHandle(host, context) : undefined;
  return host.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    const now = Date.now();
    if (await closeTicketInTx(tx, ticket, now)) {
      touchTicket(ticket, now);
      await invalidateTicketQuestionsInTx(tx, ticket.id, now, "all");
      if (root)
        await recordUserTicketFactInTx(tx, root, {
          ticketId: ticket.id,
          body: `User closed Ticket ${ticketId}. Do not reopen it unless the user asks. Any earlier unhandled messages or questions for this Ticket are superseded by this closure.`,
        });
    }
    return toTicket(
      ticket,
      await workerActivitiesInTx(tx, ticket),
      await ticketTaskCountsInTx(tx, ticket),
    );
  }, context);
}

export async function closeWorker(
  host: TicketHost,
  workerId: WorkerId,
  by: Actor,
  context: Context,
  options: {
    readonly expectedTicketId?: TicketId;
    readonly stopTasks?: boolean;
    readonly cleanupTask: WorkerCleanupTask;
  },
): Promise<CloseWorkerResponse> {
  const stopTasks = options.stopTasks === true;
  const root = by === "user" ? await requireRootHandle(host, context) : undefined;
  return host.commit(async (tx) => {
    const owner = await workerInTx(tx, workerId);
    if (
      !owner ||
      (options.expectedTicketId !== undefined && owner.ticket.id !== options.expectedTicketId)
    ) {
      throw new ProjectError("ticket_not_found", `Unknown Worker ${workerId}.`);
    }
    const { ticket, worker } = owner;
    const isOpen = worker.closedAt === undefined;
    if (isOpen && !stopTasks) {
      const active = await pendingTasksInTx(tx, workerConversationId(worker.id));
      if (active.length > 0) {
        return {
          closed: false,
          reason: "background_tasks_active",
          tasks: active.map((task) => ({
            id: task.id,
            status: task.status,
            command: task.command,
          })),
          ticket: toTicket(
            ticket,
            await workerActivitiesInTx(tx, ticket),
            await ticketTaskCountsInTx(tx, ticket),
          ),
        } satisfies CloseWorkerResponse;
      }
    }
    const now = Date.now();
    const factBody = `User closed Worker ${workerId} on ${ticket.id} from the Board. Do not restart or reopen it unless the user asks. Any earlier unhandled messages or questions for this Worker are superseded by this closure.`;
    if (root && isOpen)
      await recordUserTicketFactInTx(tx, root, { ticketId: ticket.id, body: factBody });
    if (await closeWorkerInTx(tx, worker, now, { cleanupTask: options.cleanupTask })) {
      touchTicket(ticket, now);
    }
    return {
      closed: true,
      ticket: toTicket(
        ticket,
        await workerActivitiesInTx(tx, ticket),
        await ticketTaskCountsInTx(tx, ticket),
      ),
    } satisfies CloseWorkerResponse;
  }, context);
}

export async function deleteTicket(
  host: TicketHost,
  ticketId: TicketId,
  context: Context,
): Promise<TicketId> {
  const root = await requireRootHandle(host, context);
  return host.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    const { id } = ticket;
    for (const worker of ticket.workers) {
      const conversationId = workerConversationId(worker.id);
      const state = await tx.doc(WorkerRunDoc, conversationId);
      const live = await tx.doc(LiveDoc, conversationId);
      const active = await pendingTasksInTx(tx, conversationId);
      if (state.stopping || live.run !== undefined)
        throw new ProjectError(
          "ticket_busy",
          `Worker cleanup or active run is still in progress for Worker ${worker.id} on Ticket ${id}; wait for cleanup to finish before deleting.`,
        );
      if (active.length > 0)
        throw new ProjectError(
          "ticket_busy",
          `Stop background tasks before deleting Ticket ${id} (Worker ${worker.id} has active background tasks).`,
        );
    }
    const now = Date.now();
    await invalidateTicketQuestionsInTx(tx, id, now, "all");
    await recordUserTicketFactInTx(tx, root, {
      ticketId: id,
      body: `User deleted Ticket ${id}. Do not recreate it unless the user asks. Any earlier unhandled messages or questions for this Ticket are superseded by its deletion.`,
    });
    await retireTicket(tx, ticket);
    return id;
  }, context);
}

export const WorkerReply = defineSignal({
  name: "eevee.worker-reply",
  version: 1,
  schema: str(),
});
