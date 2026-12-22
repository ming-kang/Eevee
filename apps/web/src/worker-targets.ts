import {
  isClosedTicket,
  type StopTicketRequest,
  type Ticket,
  type TicketWorker,
  type TicketWorkerProgress,
} from "@eevee/protocol";

export function workerStopRequest(
  ticket: Ticket,
  target: Pick<TicketWorker, "id">,
): StopTicketRequest | undefined {
  const worker = ticket.workers.find((item) => item.id === target.id);
  return ticket.status === "running" && worker?.status === "running"
    ? { status: "stopped", workerId: worker.id }
    : undefined;
}

export function ticketStopRequest(ticket: Ticket): StopTicketRequest | undefined {
  return ticket.status === "running" || (ticket.activeTasks > 0 && ticket.status !== "stopping")
    ? { status: "stopped", allWorkers: true, expectedRevision: ticket.revision }
    : undefined;
}

export function ticketProgressRows(
  ticket: Ticket,
  active: readonly TicketWorkerProgress[] | undefined,
) {
  if (!active?.length) return [];
  const stopping = new Set(
    ticket.workers.filter((worker) => worker.status === "stopping").map((worker) => worker.id),
  );
  return active.map((row) => ({
    ...row,
    status:
      ticket.status === "stopping" || stopping.has(row.workerId)
        ? ("stopping" as const)
        : ("running" as const),
  }));
}

export function canContinueTicket(ticket: Ticket) {
  return isClosedTicket(ticket) || ["failed", "blocked", "stopped"].includes(ticket.status);
}

export function ticketAttentionWorkers(ticket: Ticket) {
  if (ticket.status !== "failed" && ticket.status !== "blocked") return [];
  return ticket.workers.filter(
    ({ status, dispatchNo }) =>
      status === ticket.status && dispatchNo > (ticket.closedThrough ?? 0),
  );
}

export function ticketHasReport(ticket: Ticket) {
  return ticket.workers.some(
    ({ status, reportSpecVersion }) =>
      reportSpecVersion !== undefined || status === "review" || status === "blocked",
  );
}

export function workerDisplayName(
  worker: Pick<TicketWorker, "id" | "title"> | TicketWorkerProgress,
) {
  return `${"workerId" in worker ? worker.workerId : worker.id} · ${worker.title}`;
}
