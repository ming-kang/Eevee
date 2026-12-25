import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type DocumentReader,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { TicketId, WorkerId } from "@eevee/protocol";
import {
  activeTaskCount,
  type StoredTicket,
  TicketDoc,
  TicketIndexDoc,
  type TicketIndexState,
  WorkerRunDoc,
  type WorkerRunState,
  WorkQueueDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { workerConversationId } from "./ticket-workers.ts";

export function touchTicket(ticket: StoredTicket, at = Date.now()): void {
  ticket.updatedAt = at;
}

function remove(ids: TicketId[], id: TicketId): void {
  const index = ids.indexOf(id);
  if (index !== -1) ids.splice(index, 1);
}

export async function setTicketClosed(
  tx: Tx,
  ticket: StoredTicket,
  closed: boolean,
): Promise<void> {
  const board = await tx.doc(TicketIndexDoc);
  remove(board.openIds, ticket.id);
  remove(board.closedIds, ticket.id);
  (closed ? board.closedIds : board.openIds).push(ticket.id);
}

export async function trackTicketTasks(tx: Tx, ticket: StoredTicket): Promise<void> {
  const { taskTicketIds } = await tx.doc(WorkQueueDoc);
  const active = activeTaskCount(ticket) > 0;
  if (active === taskTicketIds.includes(ticket.id)) return;
  if (active) taskTicketIds.push(ticket.id);
  else remove(taskTicketIds, ticket.id);
}

export async function retireTicket(tx: Tx, ticket: StoredTicket): Promise<void> {
  const index = await tx.doc(TicketIndexDoc);
  remove(index.openIds, ticket.id);
  remove(index.closedIds, ticket.id);
  await tx.retireDoc(TicketDoc, ticket.id);
}

export async function readTicketsById(
  reader: DocumentReader,
  ids: readonly TicketId[],
  context: Context,
): Promise<StoredTicket[]> {
  const docs = await Promise.all(ids.map((id) => reader.snapshot(TicketDoc, id, context)));
  return docs.flatMap((doc) => doc?.ticket ?? []);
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

export async function openTickets(
  reader: DocumentReader,
  context: Context,
): Promise<StoredTicket[]> {
  const index = await reader.snapshot(TicketIndexDoc, context);
  return readTicketsById(reader, index?.openIds ?? [], context);
}

function requireTicket(ticket: StoredTicket | undefined, id: TicketId): StoredTicket {
  if (ticket?.id !== id) throw new ProjectError("ticket_not_found", `Unknown Ticket ${id}.`);
  return ticket;
}

function parseTicketId(ticketId: TicketId): TicketId {
  if (!TicketId.is(ticketId))
    throw new ProjectError("ticket_not_found", `Unknown Ticket ${ticketId}.`);
  return ticketId;
}

export async function readStoredTicket(
  reader: DocumentReader,
  ticketId: TicketId,
  context: Context,
): Promise<StoredTicket> {
  const id = parseTicketId(ticketId);
  return requireTicket((await reader.snapshot(TicketDoc, id, context))?.ticket, id);
}

export async function requireTicketInTx(tx: Tx, ticketId: TicketId): Promise<StoredTicket> {
  const id = parseTicketId(ticketId);
  return requireTicket((await tx.doc(TicketDoc, id, null)).ticket, id);
}

function workerOwner(ticket: StoredTicket | undefined, workerId: WorkerId) {
  const worker = ticket?.workers.find((item) => item.id === workerId);
  return ticket && worker ? { ticket, worker } : undefined;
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
  const ticketId = state.ticketId;
  if (!ticketId || !TicketId.is(ticketId)) return;
  return workerOwner((await tx.doc(TicketDoc, ticketId, null)).ticket, workerId);
}

export async function workerForId(reader: DocumentReader, workerId: WorkerId, context: Context) {
  if (!WorkerId.is(workerId) || WorkerId.number(workerId) === ROOT_CONVERSATION_ID) return;
  const state = await reader.snapshot(WorkerRunDoc, workerConversationId(workerId), context);
  const ticketId = state?.ticketId;
  if (!ticketId || !TicketId.is(ticketId)) return;
  return workerOwner((await reader.snapshot(TicketDoc, ticketId, context))?.ticket, workerId);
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
