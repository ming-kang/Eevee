import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type Harness,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import type { TicketRun, TicketWorker } from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, TicketsDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";

export function currentWorker(ticket: Readonly<StoredTicket>): StoredWorker | undefined {
  let current: StoredWorker | undefined;
  for (const worker of ticket.workers) {
    if (!current || worker.n > current.n) current = worker;
  }
  return current;
}

export function requireWorker(
  ticket: Readonly<StoredTicket>,
  conversationId: number,
): StoredWorker {
  const worker = ticket.workers.find((worker) => worker.conversationId === conversationId);
  if (!worker)
    throw new ProjectError(
      "ticket_not_found",
      `Unknown Worker ${conversationId} on Ticket ${ticket.id}.`,
    );
  return worker;
}

export function findWorker(tickets: readonly StoredTicket[], conversationId: number) {
  for (const ticket of tickets) {
    const worker = ticket.workers.find((item) => item.conversationId === conversationId);
    if (worker) return { ticket, worker };
  }
  return undefined;
}

export function workerRun(worker: TicketWorker): TicketRun {
  const { conversationId, n, cwd, startedAt, updatedAt, model, profile, failure } = worker;
  return {
    conversationId,
    n,
    cwd,
    startedAt,
    updatedAt,
    ...(model && { model: { ...model } }),
    ...(profile && { profile }),
    ...(failure && { failure: { ...failure } }),
  };
}

export function toWorker(worker: StoredWorker): TicketWorker {
  return {
    ...workerRun(worker),
    assignment: worker.assignment,
    ...(worker.progress && { progress: worker.progress }),
    ...(worker.outcome && { outcome: worker.outcome }),
  };
}

export async function verifyWorkerBindings(harness: Harness, context: Context): Promise<void> {
  const board = await harness.snapshot(TicketsDoc, context);
  const seen = new Set<number>([ROOT_CONVERSATION_ID]);
  for (const ticket of board?.tickets ?? []) {
    const runs = new Set<number>();
    for (const worker of ticket.workers) {
      const { conversationId, n } = worker;
      if (
        seen.has(conversationId) ||
        runs.has(n) ||
        !(await harness.conversation(conversationId as ConversationId, context))
      )
        throw new ProjectError(
          "invalid_action",
          `Invalid Worker ${conversationId} on Ticket ${ticket.id}.`,
        );
      seen.add(conversationId);
      runs.add(n);
    }
    if ((ticket.status === "running" || ticket.status === "stopping") && !ticket.workers.length)
      throw new ProjectError("invalid_action", `No Worker for active Ticket ${ticket.id}.`);
  }
}
