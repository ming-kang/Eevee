import type {
  SendMessageRequest,
  Ticket,
  TicketWorker,
  UpdateTicketRequest,
} from "@eevee/protocol";

export type TicketRecipient =
  | { readonly kind: "router" }
  | { readonly kind: "new" }
  | { readonly kind: "worker"; readonly conversationId: number };

export function defaultTicketRecipient(): TicketRecipient {
  return { kind: "router" };
}

export function selectedTicketWorker(
  workers: readonly TicketWorker[],
  recipient: TicketRecipient,
): TicketWorker | undefined {
  return recipient.kind === "worker"
    ? workers.find((worker) => worker.conversationId === recipient.conversationId)
    : undefined;
}

export function stoppableTicketWorker(
  ticket: Ticket,
  recipient: TicketRecipient,
): TicketWorker | undefined {
  const selected = selectedTicketWorker(ticket.workers, recipient);
  return ticket.status === "running" && selected?.status === "running" ? selected : undefined;
}

export function workerStopRequest(
  ticket: Ticket,
  recipient: TicketRecipient,
): UpdateTicketRequest | undefined {
  const worker = stoppableTicketWorker(ticket, recipient);
  return worker
    ? { status: "stopped", conversationId: worker.conversationId, run: worker.n }
    : undefined;
}

export function ticketStopRequest(ticket: Ticket): UpdateTicketRequest | undefined {
  return ticket.status === "running" || (ticket.activeTasks > 0 && ticket.status !== "stopping")
    ? { status: "stopped", allWorkers: true, expectedRevision: ticket.revision }
    : undefined;
}

export function workerSendBlock(
  ticket: Ticket,
  recipient: TicketRecipient,
): "missing" | "ticket-stopping" | "worker-stopping" | undefined {
  if (recipient.kind === "router") return undefined;
  const selected = selectedTicketWorker(ticket.workers, recipient);
  if (recipient.kind === "worker" && !selected) return "missing";
  if (ticket.status === "stopping") return "ticket-stopping";
  return selected?.status === "stopping" ? "worker-stopping" : undefined;
}

export function selectedTicketProgress(
  ticket: Ticket,
  recipient: TicketRecipient,
): string | undefined {
  if (recipient.kind === "worker") return selectedTicketWorker(ticket.workers, recipient)?.progress;
  return ticket.workers.length > 1 ? undefined : ticket.progress;
}

export function ticketWorkerReport(ticket: Ticket, conversationId: number): Ticket["report"] {
  return ticket.report?.entryRef.conversationId === conversationId ? ticket.report : undefined;
}

export function newWorkerAssignment(instructions: string): string {
  return instructions.trim();
}

export function ticketWorkerTarget(
  recipient: Exclude<TicketRecipient, { readonly kind: "router" }>,
  instructions = "",
  profile?: string,
) {
  if (recipient.kind === "worker")
    return { kind: "continue" as const, conversationId: recipient.conversationId };
  return {
    kind: "new" as const,
    assignment: newWorkerAssignment(instructions),
    ...(profile ? { profile } : {}),
  };
}

export function routerTicketMessage(ticketId: string, input: SendMessageRequest) {
  return { ...input, ticket: { ticketId } };
}
