import {
  isClosedTicket,
  isWorking,
  type StopTicketRequest,
  type Ticket,
  type TicketWorker,
  ticketActivity,
} from "@eevee/protocol";
import { failureSection } from "./run-feedback.ts";

const canStop = (worker: TicketWorker) => isWorking(worker) || worker.status === "replied";

export function workerStopRequest(
  ticket: Ticket,
  target: Pick<TicketWorker, "id">,
): StopTicketRequest | undefined {
  const worker = ticket.workers.find((item) => item.id === target.id);
  return !isClosedTicket(ticket) && worker && canStop(worker)
    ? { status: "stopped", workerId: worker.id }
    : undefined;
}

export function ticketStopRequest(ticket: Ticket): StopTicketRequest | undefined {
  if (isClosedTicket(ticket)) return undefined;
  return ticket.activeTasks > 0 || ticket.workers.some(canStop)
    ? { status: "stopped", allWorkers: true, expectedRevision: ticket.revision }
    : undefined;
}

export function canContinueTicket(ticket: Ticket) {
  return ticket.status !== "open" || ticketActivity(ticket) === "failed";
}

export function workerFailureSettings(workers: readonly TicketWorker[]) {
  const targets = new Map<
    string,
    { section: "providers" | "models"; provider: string | undefined }
  >();
  for (const { failure, model } of workers) {
    const section = failure && failureSection(failure.reason, failure.detail);
    if (!section) continue;
    const provider = section === "providers" ? model?.provider : undefined;
    targets.set(`${section}:${provider}`, { section, provider });
  }
  return [...targets.values()];
}

export function workerDisplayName({ id, title }: Pick<TicketWorker, "id" | "title">) {
  return `${id} · ${title}`;
}
