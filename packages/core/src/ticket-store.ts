import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader, Tx } from "@earendil-works/pi-durable";
import type { TicketStatus } from "@eevee/protocol";
import {
  type StoredTicket,
  TicketDoc,
  TicketIndexDoc,
  WorkerBindingDoc,
  WorkQueueDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";

export const ACTIVE_TICKET_STATUSES: ReadonlySet<TicketStatus> = new Set(["running", "stopping"]);
const OPEN_TICKET_STATUSES: ReadonlySet<TicketStatus> = new Set([
  ...ACTIVE_TICKET_STATUSES,
  "review",
  "blocked",
  "failed",
]);

function remove(ids: string[], id: string): void {
  const index = ids.indexOf(id);
  if (index !== -1) ids.splice(index, 1);
}

export async function setTicketStatus(
  tx: Tx,
  ticket: StoredTicket,
  next: TicketStatus,
): Promise<void> {
  const { id, status } = ticket;
  if (next === status) return;
  if (ACTIVE_TICKET_STATUSES.has(status) !== ACTIVE_TICKET_STATUSES.has(next)) {
    const { ticketIds } = await tx.doc(WorkQueueDoc);
    if (ACTIVE_TICKET_STATUSES.has(next)) ticketIds.push(id);
    else remove(ticketIds, id);
  }
  if (OPEN_TICKET_STATUSES.has(status) !== OPEN_TICKET_STATUSES.has(next)) {
    const { openIds } = await tx.doc(TicketIndexDoc);
    if (OPEN_TICKET_STATUSES.has(next)) openIds.push(id);
    else remove(openIds, id);
  }
  if (status === "failed" || next === "failed") {
    (await tx.doc(TicketIndexDoc)).failedCount += next === "failed" ? 1 : -1;
  }
  ticket.status = next;
}

export async function trackTicketTasks(
  tx: Tx,
  ticket: StoredTicket,
  previous: number,
): Promise<void> {
  if (Boolean(previous) === Boolean(ticket.activeTasks)) return;
  const { taskTicketIds } = await tx.doc(WorkQueueDoc);
  if (ticket.activeTasks) taskTicketIds.push(ticket.id);
  else remove(taskTicketIds, ticket.id);
}

export async function retireTicket(tx: Tx, ticket: StoredTicket): Promise<void> {
  const index = await tx.doc(TicketIndexDoc);
  remove(index.ids, ticket.id);
  remove(index.openIds, ticket.id);
  if (ticket.status === "failed") index.failedCount--;
  for (const worker of ticket.workers) {
    await tx.retireDoc(WorkerBindingDoc, String(worker.conversationId));
  }
  await tx.retireDoc(TicketDoc, ticket.id);
}

export async function readTicketsById(
  reader: DocumentReader,
  ids: readonly string[],
  context: Context,
): Promise<StoredTicket[]> {
  const docs = await Promise.all(ids.map((id) => reader.snapshot(TicketDoc, id, context)));
  return docs.flatMap((doc) => doc?.ticket ?? []);
}

export async function listStoredTickets(
  reader: DocumentReader,
  context: Context,
): Promise<StoredTicket[]> {
  const index = await reader.snapshot(TicketIndexDoc, context);
  return readTicketsById(reader, index?.ids ?? [], context);
}

export async function activeTickets(
  reader: DocumentReader,
  context: Context,
): Promise<StoredTicket[]> {
  const queue = await reader.snapshot(WorkQueueDoc, context);
  return readTicketsById(reader, queue?.ticketIds ?? [], context);
}

function requireTicket(ticket: StoredTicket | undefined, id: string): StoredTicket {
  if (!ticket) throw new ProjectError("ticket_not_found", `Unknown Ticket ${id}.`);
  return ticket;
}

export async function readStoredTicket(
  reader: DocumentReader,
  ticketId: string,
  context: Context,
): Promise<StoredTicket> {
  const id = ticketId.trim();
  return requireTicket((await reader.snapshot(TicketDoc, id, context))?.ticket, id);
}

export async function requireTicketInTx(tx: Tx, ticketId: string): Promise<StoredTicket> {
  const id = ticketId.trim();
  return requireTicket((await tx.doc(TicketDoc, id, null)).ticket, id);
}

function workerOwner(ticket: StoredTicket | undefined, conversationId: number) {
  const worker = ticket?.workers.find((item) => item.conversationId === conversationId);
  return ticket && worker ? { ticket, worker } : undefined;
}

export async function workerInTx(tx: Tx, conversationId: number) {
  const { ticketId } = await tx.doc(WorkerBindingDoc, String(conversationId), null);
  if (!ticketId) {
    await tx.retireDoc(WorkerBindingDoc, String(conversationId));
    return;
  }
  return workerOwner((await tx.doc(TicketDoc, ticketId, null)).ticket, conversationId);
}

export async function ticketForConversation(
  reader: DocumentReader,
  conversationId: number,
  context: Context,
) {
  const binding = await reader.snapshot(WorkerBindingDoc, String(conversationId), context);
  if (!binding?.ticketId) return;
  return workerOwner(
    (await reader.snapshot(TicketDoc, binding.ticketId, context))?.ticket,
    conversationId,
  );
}
