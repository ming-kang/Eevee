import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationHandle,
  type ConversationId,
  type DocumentReader,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { pendingTasksInTx } from "@eevee/agent";
import type { Actor, CloseWorkerResponse, Ticket, TicketId, WorkerId } from "@eevee/protocol";
import { ProjectError } from "./errors.ts";
import { recordUserTicketFactInTx } from "./notice.ts";
import { readTicketTaskCounts, ticketTaskCountsInTx } from "./task-events.ts";
import { closeWorkerInTx } from "./ticket-closure.ts";
import {
  listStoredTickets,
  readStoredTicket,
  requireTicketInTx,
  requireWorkerInTx,
  touchWorker,
} from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import { readWorkerActivities, toTicket, workerActivitiesInTx } from "./views.ts";
import type { WorkerCleanupTask } from "./worker-cleanup.ts";

type TicketHost = DocumentReader & {
  conversation(id: ConversationId, context: Context): Promise<ConversationHandle | undefined>;
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
};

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

async function requireRootHandle(host: TicketHost, context: Context): Promise<ConversationHandle> {
  const root = await host.conversation(ROOT_CONVERSATION_ID, context);
  if (!root) throw new ProjectError("not_ready", "Router is not available.");
  return root;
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
    const { ticket: owner, worker } = await requireWorkerInTx(
      tx,
      workerId,
      options.expectedTicketId,
    );
    const ticket = await requireTicketInTx(tx, owner.id);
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
      touchWorker(worker, now);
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
