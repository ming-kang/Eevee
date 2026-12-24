import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type DocumentReader,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { isClosedTicket, TicketId, WorkerId } from "@eevee/protocol";
import {
  type StoredTicket,
  TicketDoc,
  TicketIndexDoc,
  type TicketIndexState,
  WorkerBindingDoc,
  WorkerRunDoc,
  WorkQueueDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { appendEvents, type EventDraft } from "./events.ts";
import { nextRevision } from "./revision.ts";
import { workerConversationId } from "./ticket-workers.ts";

export async function recordTicketRevision(
  tx: Tx,
  ticket: StoredTicket,
  events: readonly EventDraft[],
  next = nextRevision(ticket),
): Promise<void> {
  if (events.length) {
    ticket.revision = next.revision;
    ticket.updatedAt = next.updatedAt;
    await appendEvents(tx, ticket.id, events, next.updatedAt);
  }
  await syncWorkQueue(tx, ticket);
}

function remove(ids: TicketId[], id: TicketId): void {
  const index = ids.indexOf(id);
  if (index !== -1) ids.splice(index, 1);
}

export async function hasTicketWorkInTx(tx: Tx, ticket: StoredTicket): Promise<boolean> {
  for (const worker of ticket.workers) {
    if (worker.closedAt !== undefined) continue;
    const state = await tx.doc(WorkerRunDoc, workerConversationId(worker.id));
    if (
      state.queue !== undefined ||
      state.runStartedAt !== undefined ||
      state.question !== undefined
    )
      return true;
  }
  return false;
}

async function syncWorkQueue(tx: Tx, ticket: StoredTicket): Promise<void> {
  const { ticketIds } = await tx.doc(WorkQueueDoc);
  const working = !isClosedTicket(ticket) && (await hasTicketWorkInTx(tx, ticket));
  if (ticketIds.includes(ticket.id) === working) return;
  if (working) ticketIds.push(ticket.id);
  else remove(ticketIds, ticket.id);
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

export async function trackTicketTasks(
  tx: Tx,
  ticket: StoredTicket,
  previous: number,
): Promise<void> {
  if (Boolean(previous) === Boolean(ticket.activeTasks)) return;
  const { taskTicketIds } = await tx.doc(WorkQueueDoc);
  if (ticket.activeTasks) {
    if (!taskTicketIds.includes(ticket.id)) taskTicketIds.push(ticket.id);
  } else remove(taskTicketIds, ticket.id);
}

export async function retireTicket(tx: Tx, ticket: StoredTicket): Promise<void> {
  const index = await tx.doc(TicketIndexDoc);
  remove(index.openIds, ticket.id);
  remove(index.closedIds, ticket.id);
  for (const worker of ticket.workers) {
    await tx.retireDoc(WorkerBindingDoc, worker.id);
  }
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

export async function activeTickets(
  reader: DocumentReader,
  context: Context,
): Promise<StoredTicket[]> {
  const queue = await reader.snapshot(WorkQueueDoc, context);
  return readTicketsById(reader, queue?.ticketIds ?? [], context);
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
  if (!WorkerId.is(workerId)) return;
  const { ticketId } = await tx.doc(WorkerBindingDoc, workerId, null);
  if (!ticketId || !TicketId.is(ticketId)) {
    await tx.retireDoc(WorkerBindingDoc, workerId);
    return;
  }
  return workerOwner((await tx.doc(TicketDoc, ticketId, null)).ticket, workerId);
}

export async function workerForId(reader: DocumentReader, workerId: WorkerId, context: Context) {
  if (!WorkerId.is(workerId)) return;
  const binding = await reader.snapshot(WorkerBindingDoc, workerId, context);
  if (!binding?.ticketId || !TicketId.is(binding.ticketId)) return;
  return workerOwner(
    (await reader.snapshot(TicketDoc, binding.ticketId, context))?.ticket,
    workerId,
  );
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
