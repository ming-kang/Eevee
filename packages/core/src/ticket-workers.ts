import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { type TicketWorker, WorkerId } from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, WorkerBindingDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { TicketEventDraft } from "./events.ts";
import { activeTickets, setTicketStatus } from "./ticket-store.ts";

export function workerConversationId(workerId: WorkerId): ConversationId {
  return WorkerId.number(workerId) as ConversationId;
}

export function latestDispatch(ticket: Readonly<StoredTicket>): StoredWorker | undefined {
  return ticket.workers.at(-1);
}

export function hasActiveRun<T extends TicketWorker>(
  worker: T,
): worker is T & { status: "running" | "stopping" } {
  return worker.status === "running" || worker.status === "stopping";
}

export function workStatus(ticket: Readonly<StoredTicket>): StoredTicket["status"] {
  if (ticket.wholeStopRequested)
    return ticket.activeTasks || ticket.workers.some(hasActiveRun) ? "stopping" : "stopped";
  if (ticket.workers.some((w) => w.status === "running")) return "running";
  if (ticket.workers.some((w) => w.status === "stopping")) return "stopping";
  const current = ticket.workers.filter(
    (worker) => worker.dispatchNo > (ticket.closedThrough ?? 0),
  );
  if (!current.length) return ticket.status;
  if (current.some((worker) => worker.status === "review")) return "review";
  if (current.some((worker) => worker.status === "blocked")) return "blocked";
  return current.some((worker) => worker.status === "failed") ? "failed" : "stopped";
}

export async function syncTicketActivity(
  tx: Tx,
  ticket: StoredTicket,
  worker?: StoredWorker,
): Promise<TicketEventDraft[]> {
  const from = ticket.status;
  const to = workStatus(ticket);
  if (from === to) return [];
  await setTicketStatus(tx, ticket, to);
  return [{ type: "ticket.status", data: { from, to }, worker }];
}

export function requireWorker(ticket: Readonly<StoredTicket>, workerId: WorkerId): StoredWorker {
  const worker = ticket.workers.find((worker) => worker.id === workerId);
  if (!worker)
    throw new ProjectError(
      "ticket_not_found",
      `Unknown Worker ${workerId} on Ticket ${ticket.id}.`,
    );
  return worker;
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
  const tickets = await activeTickets(harness, context);
  const active: StoredWorker[] = [];
  const seen = new Set<WorkerId>();
  for (const ticket of tickets) {
    let lastDispatchNo = 0;
    let running = false;
    let stopping = false;
    for (const worker of ticket.workers) {
      const { id, dispatchNo } = worker;
      const binding = await harness.snapshot(WorkerBindingDoc, id, context);
      if (
        !WorkerId.is(id) ||
        id === WorkerId.from(ROOT_CONVERSATION_ID) ||
        seen.has(id) ||
        dispatchNo <= lastDispatchNo ||
        binding?.ticketId !== ticket.id
      )
        throw new ProjectError("invalid_action", `Invalid Worker ${id} on Ticket ${ticket.id}.`);
      seen.add(id);
      lastDispatchNo = dispatchNo;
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
