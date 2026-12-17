import type { Context } from "@earendil-works/chord/context";
import { type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { TicketWorker } from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, TicketsDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { TicketEventDraft } from "./events.ts";

export function latestDispatch(ticket: Readonly<StoredTicket>): StoredWorker | undefined {
  return ticket.workers.at(-1);
}

export function hasActiveRun<T extends TicketWorker>(
  worker: T,
): worker is T & { status: "running" | "stopping" } {
  return worker.status === "running" || worker.status === "stopping";
}

function workStatus(ticket: Readonly<StoredTicket>): StoredTicket["status"] {
  if (ticket.wholeStopRequested)
    return ticket.activeTasks || ticket.workers.some(hasActiveRun) ? "stopping" : "stopped";
  if (ticket.workers.some((w) => w.status === "running")) return "running";
  if (ticket.workers.some((w) => w.status === "stopping")) return "stopping";
  const current = ticket.workers.filter((worker) => worker.n > (ticket.closedThrough ?? 0));
  if (!current.length) return ticket.status;
  if (current.some((worker) => worker.status === "review")) return "review";
  if (current.some((worker) => worker.status === "blocked")) return "blocked";
  return current.some((worker) => worker.status === "failed") ? "failed" : "stopped";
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

export function toWorker({ activeTasks: _, ...worker }: StoredWorker): TicketWorker {
  return {
    ...worker,
    ...(worker.model && { model: { ...worker.model } }),
    ...(worker.failure && { failure: { ...worker.failure } }),
  };
}

export async function verifyWorkerBindings(
  harness: Harness,
  context: Context,
): Promise<StoredWorker[]> {
  const board = await harness.snapshot(TicketsDoc, context);
  const active: StoredWorker[] = [];
  const seen = new Set<number>([ROOT_CONVERSATION_ID]);
  for (const ticket of board?.tickets ?? []) {
    let lastRun = 0;
    let running = false;
    let stopping = false;
    for (const worker of ticket.workers) {
      const { conversationId, n } = worker;
      if (seen.has(conversationId) || n <= lastRun)
        throw new ProjectError(
          "invalid_action",
          `Invalid Worker ${conversationId} on Ticket ${ticket.id}.`,
        );
      seen.add(conversationId);
      lastRun = n;
      if (hasActiveRun(worker)) active.push(worker);
      running ||= worker.status === "running";
      stopping ||= worker.status === "stopping";
    }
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
  return active;
}
