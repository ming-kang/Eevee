import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { isClosedTicket, type TicketWorker, WorkerId } from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, WorkerBindingDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { listStoredTickets, setTicketStatus, type TicketRevisionEvent } from "./ticket-store.ts";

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

export function awaitingFeedback(worker: TicketWorker): boolean {
  return worker.status === "review" || worker.status === "blocked";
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
  return current.some((worker) => worker.status === "failed") ? "failed" : "review";
}

export async function syncTicketActivity(
  tx: Tx,
  ticket: StoredTicket,
  worker?: StoredWorker,
): Promise<TicketRevisionEvent[]> {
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

export async function verifyWorkerBindings(
  harness: Harness,
  context: Context,
): Promise<StoredWorker[]> {
  const tickets = (await listStoredTickets(harness, context)).filter(
    (ticket) => !isClosedTicket(ticket),
  );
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
        throw new ProjectError("internal_error", `Invalid Worker ${id} on Ticket ${ticket.id}.`);
      seen.add(id);
      lastDispatchNo = dispatchNo;
      if (hasActiveRun(worker) || awaitingFeedback(worker)) active.push(worker);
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
        "internal_error",
        `Inconsistent Worker activity for Ticket ${ticket.id}.`,
      );
  }
  return active;
}
