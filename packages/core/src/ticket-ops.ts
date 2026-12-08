import { randomBytes } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader, Tx } from "@earendil-works/pi-durable";
import type {
  CreateTicketRequest,
  DeleteRequest,
  Ticket,
  TicketId,
  UpdateTicketRequest,
  Worker,
  WorkerId,
} from "@eevee/protocol";
import { type StoredTicket, TicketsDoc, WorkerDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { invalidateWorkerReportsInTx } from "./notice.ts";
import { assertExpectedRevision, bumpRevision, withRevision } from "./revision.ts";

type TicketHost = DocumentReader & {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
};

function copyTicket(ticket: StoredTicket): Ticket {
  return { ...withRevision(ticket), assignmentGeneration: ticket.assignmentGeneration ?? 0 };
}

function ticketTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed === "") throw new ProjectError("invalid_message", "Ticket title must not be empty.");
  return trimmed;
}

export function deriveTicketTitle(prompt: string, description?: string): string {
  const candidate = description?.trim() || prompt.trim().split(/\r?\n/, 1)[0]?.trim() || "";
  if (candidate === "") return "Worker task";
  return candidate.length > 80 ? `${candidate.slice(0, 79)}…` : candidate;
}

export async function listTickets(reader: DocumentReader, context: Context): Promise<Ticket[]> {
  const doc = await reader.snapshot(TicketsDoc, context);
  return doc?.tickets.map(copyTicket) ?? [];
}

export async function readTicket(
  reader: DocumentReader,
  ticketId: string,
  context: Context,
): Promise<Ticket> {
  const id = ticketId.trim();
  const doc = await reader.snapshot(TicketsDoc, context);
  const ticket = doc?.tickets.find((item) => item.id === id);
  if (ticket === undefined) throw new ProjectError("ticket_not_found", `Unknown Ticket ${id}.`);
  return copyTicket(ticket);
}

export async function createTicketInTx(
  tx: Tx,
  input: CreateTicketRequest & { readonly workerId?: WorkerId },
  now = Date.now(),
): Promise<Ticket> {
  const title = ticketTitle(input.title);
  const profile = input.profile?.trim();
  const doc = await tx.doc(TicketsDoc);
  let id: TicketId;
  do id = `tk-${randomBytes(4).toString("hex")}`;
  while (doc.tickets.some((item) => item.id === id));
  const ticket: Ticket = {
    id,
    title,
    body: input.body ?? "",
    status: "open",
    ...(profile ? { profile } : {}),
    ...(input.workerId === undefined ? {} : { workerId: input.workerId }),
    createdAt: now,
    updatedAt: now,
    revision: 1,
    assignmentGeneration: input.workerId === undefined ? 0 : 1,
  };
  doc.tickets.push(ticket);
  return copyTicket(ticket);
}

export async function bindTicketInTx(
  tx: Tx,
  ticketId: TicketId,
  workerId: WorkerId,
  now = Date.now(),
): Promise<Ticket> {
  const { tickets } = await tx.doc(TicketsDoc);
  const ticket = tickets.find((item) => item.id === ticketId);
  if (ticket === undefined)
    throw new ProjectError("ticket_not_found", `Unknown Ticket ${ticketId}.`);
  if (ticket.workerId !== undefined) {
    for (const submission of await invalidateWorkerReportsInTx(tx, ticket.workerId)) {
      tx.settleSubmission(submission, { status: "unanswered", reason: "invalidated" });
    }
  }
  ticket.workerId = workerId;
  ticket.assignmentGeneration = (ticket.assignmentGeneration ?? 0) + 1;
  ticket.status = "open";
  bumpRevision(ticket, now);
  return copyTicket(ticket);
}

export function createTicket(
  host: TicketHost,
  input: CreateTicketRequest,
  context: Context,
): Promise<Ticket> {
  return host.commit((tx) => createTicketInTx(tx, input), context);
}

export function updateTicket(
  host: TicketHost,
  ticketId: string,
  input: UpdateTicketRequest,
  context: Context,
): Promise<Ticket> {
  const id = ticketId.trim();
  return host.commit(async (tx) => {
    const { tickets } = await tx.doc(TicketsDoc);
    const ticket = tickets.find((item) => item.id === id);
    if (ticket === undefined) throw new ProjectError("ticket_not_found", `Unknown Ticket ${id}.`);
    assertExpectedRevision(`Ticket ${id}`, ticket, input.expectedRevision);
    if (input.title !== undefined) ticket.title = ticketTitle(input.title);
    if (input.body !== undefined) ticket.body = input.body;
    if (input.progress !== undefined) ticket.progress = input.progress;
    if (input.profile !== undefined) {
      const profile = input.profile?.trim();
      if (profile) ticket.profile = profile;
      else delete ticket.profile;
    }
    if (input.status !== undefined) ticket.status = input.status;
    bumpRevision(ticket);
    return copyTicket(ticket);
  }, context);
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
    tickets.splice(index, 1);
    return id;
  }, context);
}

export function updateWorkerTicketProgress(
  host: TicketHost,
  workerId: WorkerId,
  progress: string,
  context: Context,
): Promise<Ticket> {
  const trimmed = progress.trim();
  if (trimmed === "") {
    return Promise.reject(
      new ProjectError("invalid_message", "Progress update must not be empty."),
    );
  }
  return host.commit(async (tx) => {
    const { worker } = await tx.doc(WorkerDoc, workerId, null);
    if (worker === null) throw new ProjectError("worker_not_found", `Unknown Worker ${workerId}.`);
    if (worker.ticketId === undefined) {
      throw new ProjectError("ticket_not_found", `Worker ${workerId} is not linked to a Ticket.`);
    }
    const ticket = await requireTicketAssignmentInTx(tx, worker);
    ticket.progress = trimmed;
    bumpRevision(ticket);
    return copyTicket(ticket);
  }, context);
}

export async function requireTicketAssignmentInTx(tx: Tx, worker: Worker): Promise<StoredTicket> {
  const { tickets } = await tx.doc(TicketsDoc);
  const ticket = tickets.find((item) => item.id === worker.ticketId);
  if (
    ticket === undefined ||
    ticket.workerId !== worker.id ||
    (ticket.assignmentGeneration ?? 0) !== (worker.assignmentGeneration ?? 0)
  ) {
    throw new ProjectError(
      "stale_assignment",
      `stale_assignment: Worker ${worker.id} no longer owns Ticket ${worker.ticketId}.`,
    );
  }
  return ticket;
}
