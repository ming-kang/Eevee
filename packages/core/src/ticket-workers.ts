import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type Harness,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import type { TicketRun, TicketWorker } from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, TicketsDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { TicketEventDraft } from "./events.ts";

export function latestDispatch(ticket: Readonly<StoredTicket>): StoredWorker | undefined {
  let current: StoredWorker | undefined;
  for (const worker of ticket.workers) {
    if (!current || worker.n > current.n) current = worker;
  }
  return current;
}

export function hasActiveRun(
  worker: StoredWorker,
): worker is StoredWorker & { status: "running" | "stopping" } {
  return worker.status === "running" || worker.status === "stopping";
}

function workStatus(ticket: Readonly<StoredTicket>): StoredTicket["status"] {
  if (ticket.wholeStopRequested)
    return ticket.activeTasks || ticket.workers.some(hasActiveRun) ? "stopping" : "stopped";
  if (ticket.workers.some((w) => w.status === "running")) return "running";
  if (ticket.workers.some((w) => w.status === "stopping")) return "stopping";
  const current = ticket.workers.filter((worker) => worker.n > (ticket.closedThrough ?? 0));
  const first = current[0];
  if (!first) return ticket.status;
  return current.every((worker) => worker.status === first.status) ? first.status : "review";
}

export function syncTicketActivity(
  ticket: StoredTicket,
  worker?: StoredWorker,
): TicketEventDraft[] {
  const from = ticket.status;
  const to = workStatus(ticket);
  if (from === to) return [];
  ticket.status = to;
  return [{ type: "ticket.status", data: { from, to }, worker }];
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
    title: worker.title,
    assignment: worker.assignment,
    ...(worker.history === undefined ? {} : { history: worker.history }),
    ...(worker.progress && { progress: worker.progress }),
    ...(worker.reportSpecVersion !== undefined && { reportSpecVersion: worker.reportSpecVersion }),
    status: worker.status,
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
    const running = ticket.workers.some((w) => w.status === "running");
    const stopping = ticket.workers.some((w) => w.status === "stopping");
    const consistent = ticket.wholeStopRequested
      ? !running &&
        (ticket.status === "stopping" ||
          (ticket.status === "stopped" && !stopping && !ticket.activeTasks))
      : (ticket.status === "running") === running &&
        (ticket.status === "stopping") === (!running && stopping);
    if (!consistent)
      throw new ProjectError(
        "invalid_action",
        `Inconsistent Worker activity for Ticket ${ticket.id}.`,
      );
  }
}
