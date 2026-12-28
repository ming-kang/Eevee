import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type DocumentReader,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { TicketId, WorkerId } from "@eevee/protocol";
import {
  type StoredTicket,
  type StoredWorker,
  TicketDoc,
  TicketIndexDoc,
  type TicketIndexState,
  type TicketRecord,
  WorkerRunDoc,
  type WorkerRunState,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { workerConversationId } from "./ticket-workers.ts";

export function touchWorker(worker: StoredWorker, at = Date.now()): void {
  worker.updatedAt = Math.max(worker.updatedAt, at);
}

function remove(ids: TicketId[], id: TicketId): void {
  const index = ids.indexOf(id);
  if (index !== -1) ids.splice(index, 1);
}

export async function setTicketClosed(
  tx: Tx,
  ticket: TicketRecord,
  closed: boolean,
): Promise<void> {
  const board = await tx.doc(TicketIndexDoc);
  remove(board.openIds, ticket.id);
  remove(board.closedIds, ticket.id);
  (closed ? board.closedIds : board.openIds).push(ticket.id);
}

export async function retireTicket(tx: Tx, ticket: TicketRecord): Promise<void> {
  const index = await tx.doc(TicketIndexDoc);
  remove(index.openIds, ticket.id);
  remove(index.closedIds, ticket.id);
  for (const id of ticket.workerIds) {
    const run = await tx.doc(WorkerRunDoc, workerConversationId(id));
    delete run.ticketId;
    delete run.worker;
  }
  await tx.retireDoc(TicketDoc, ticket.id);
}

function parseTicketId(ticketId: TicketId): TicketId {
  if (!TicketId.is(ticketId))
    throw new ProjectError("ticket_not_found", `Unknown Ticket ${ticketId}.`);
  return ticketId;
}

function requireRecord(ticket: TicketRecord | undefined, id: TicketId): TicketRecord {
  if (ticket?.id !== id) throw new ProjectError("ticket_not_found", `Unknown Ticket ${id}.`);
  if (
    typeof ticket.content !== "string" ||
    !Array.isArray(ticket.workerIds) ||
    !Number.isSafeInteger(ticket.revision) ||
    ticket.revision < 1 ||
    !Number.isFinite(ticket.contentUpdatedAt)
  )
    throw new ProjectError(
      "internal_error",
      `Invalid Ticket record ${id}. Preserve the original project and check its data format.`,
    );
  return ticket;
}

async function withWorkers(
  ticket: TicketRecord,
  read: (id: ConversationId) => Promise<WorkerRunState | undefined>,
): Promise<StoredTicket> {
  const workers = await Promise.all(
    ticket.workerIds.map(async (id) => {
      const run = await read(workerConversationId(id));
      if (run?.ticketId !== ticket.id || run.worker?.id !== id)
        throw new ProjectError("ticket_not_found", `Unknown Worker ${id} on Ticket ${ticket.id}.`);
      return run.worker;
    }),
  );
  return { ...ticket, workers };
}

function readWorkers(reader: DocumentReader, ticket: TicketRecord, context: Context) {
  return withWorkers(ticket, (id) => reader.snapshot(WorkerRunDoc, id, context));
}

export async function readTicketsById(
  reader: DocumentReader,
  ids: readonly TicketId[],
  context: Context,
): Promise<StoredTicket[]> {
  const docs = await Promise.all(ids.map((id) => reader.snapshot(TicketDoc, id, context)));
  return Promise.all(
    docs.flatMap((doc, i) =>
      doc?.ticket
        ? [readWorkers(reader, requireRecord(doc.ticket, ids[i] as TicketId), context)]
        : [],
    ),
  );
}

export function indexedTicketIds({
  openIds,
  closedIds,
}: Pick<TicketIndexState, "openIds" | "closedIds">): TicketId[] {
  return [...openIds, ...closedIds].sort((a, b) => TicketId.number(a) - TicketId.number(b));
}

export async function listStoredTickets(
  reader: DocumentReader,
  context: Context,
): Promise<StoredTicket[]> {
  const index = await reader.snapshot(TicketIndexDoc, context);
  return readTicketsById(reader, index ? indexedTicketIds(index) : [], context);
}

export async function readStoredTicket(
  reader: DocumentReader,
  ticketId: TicketId,
  context: Context,
): Promise<StoredTicket> {
  const id = parseTicketId(ticketId);
  const doc = await reader.snapshot(TicketDoc, id, context);
  return readWorkers(reader, requireRecord(doc?.ticket, id), context);
}

export async function requireTicketRecordInTx(tx: Tx, ticketId: TicketId): Promise<TicketRecord> {
  const id = parseTicketId(ticketId);
  return requireRecord((await tx.doc(TicketDoc, id, null)).ticket, id);
}

export async function requireTicketInTx(tx: Tx, ticketId: TicketId): Promise<StoredTicket> {
  return withWorkers(await requireTicketRecordInTx(tx, ticketId), (id) => tx.doc(WorkerRunDoc, id));
}

function ownerOf(
  ticket: TicketRecord | undefined,
  worker: StoredWorker | undefined,
  workerId: WorkerId,
) {
  if (ticket && worker?.id === workerId && ticket.workerIds.includes(workerId))
    return { ticket, worker };
  return undefined;
}

export async function workerInTx(tx: Tx, workerId: WorkerId) {
  if (!WorkerId.is(workerId) || WorkerId.number(workerId) === ROOT_CONVERSATION_ID) return;
  const conversationId = workerConversationId(workerId);
  let state: WorkerRunState;
  try {
    state = await tx.doc(WorkerRunDoc, conversationId);
  } catch (error) {
    if (error instanceof Error && error.message === `Conversation ${conversationId} does not exist`)
      return;
    throw error;
  }
  if (!state.ticketId || !TicketId.is(state.ticketId)) return;
  const doc = await tx.doc(TicketDoc, state.ticketId, null);
  if (doc.ticket?.id !== state.ticketId) return;
  return ownerOf(doc.ticket, state.worker, workerId);
}

export async function requireWorkerInTx(tx: Tx, workerId: WorkerId, ticketId?: TicketId) {
  const owner = await workerInTx(tx, workerId);
  if (!owner || (ticketId !== undefined && owner.ticket.id !== ticketId))
    throw new ProjectError("ticket_not_found", `Unknown Worker ${workerId}.`);
  return owner;
}

export async function workerForId(reader: DocumentReader, workerId: WorkerId, context: Context) {
  if (!WorkerId.is(workerId) || WorkerId.number(workerId) === ROOT_CONVERSATION_ID) return;
  const state = await reader.snapshot(WorkerRunDoc, workerConversationId(workerId), context);
  const ticketId = state?.ticketId;
  if (!ticketId || !TicketId.is(ticketId)) return;
  const doc = await reader.snapshot(TicketDoc, ticketId, context);
  if (doc?.ticket?.id !== ticketId) return;
  return ownerOf(doc.ticket, state.worker, workerId);
}

export async function workerTicketId(
  reader: DocumentReader,
  workerId: WorkerId,
  context: Context,
): Promise<TicketId> {
  const owner = await workerForId(reader, workerId, context);
  if (!owner) throw new ProjectError("ticket_not_found", `Unknown Worker ${workerId}.`);
  return owner.ticket.id;
}

export async function ticketForConversation(
  reader: DocumentReader,
  conversationId: ConversationId,
  context: Context,
) {
  if (conversationId === ROOT_CONVERSATION_ID) return;
  return workerForId(reader, WorkerId.from(conversationId), context);
}
