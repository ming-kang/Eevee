import type {
  StopTicketRequest,
  Ticket,
  TicketWorker,
  TicketWorkerProgress,
} from "@eevee/protocol";

export function workerStopRequest(
  ticket: Ticket,
  target: Pick<TicketWorker, "conversationId" | "n">,
): StopTicketRequest | undefined {
  const worker = ticket.workers.find(
    (item) => item.conversationId === target.conversationId && item.n === target.n,
  );
  return ticket.status === "running" && worker?.status === "running"
    ? { status: "stopped", conversationId: worker.conversationId, run: worker.n }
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
    ticket.workers.filter((worker) => worker.status === "stopping").map((worker) => worker.n),
  );
  return active.map((row) => ({
    ...row,
    status:
      ticket.status === "stopping" || stopping.has(row.run)
        ? ("stopping" as const)
        : ("running" as const),
  }));
}

export function workerDisplayName(worker: Pick<TicketWorker, "conversationId" | "title">) {
  return `Worker-${worker.conversationId} · ${worker.title}`;
}
