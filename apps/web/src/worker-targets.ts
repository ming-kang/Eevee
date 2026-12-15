import type { SendMessageRequest, Ticket, TicketWorker } from "@eevee/protocol";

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

export function activeTicketWorker(ticket: Ticket): TicketWorker | undefined {
  if (ticket.status !== "running" && ticket.status !== "stopping") return undefined;
  return ticket.workers.find(
    (worker) =>
      worker.conversationId === ticket.run?.conversationId && worker.outcome === undefined,
  );
}

export function stoppableTicketWorker(
  ticket: Ticket,
  recipient: TicketRecipient,
): TicketWorker | undefined {
  const selected = selectedTicketWorker(ticket.workers, recipient);
  return ticket.status === "running" &&
    selected &&
    activeTicketWorker(ticket)?.conversationId === selected.conversationId
    ? selected
    : undefined;
}

export function workerSendBlock(
  ticket: Ticket,
  recipient: TicketRecipient,
): "active" | "missing" | undefined {
  if (recipient.kind === "router") return undefined;
  const busy = ticket.status === "running" || ticket.status === "stopping";
  if (recipient.kind === "new") return busy ? "active" : undefined;
  if (!selectedTicketWorker(ticket.workers, recipient)) return "missing";
  return busy && activeTicketWorker(ticket)?.conversationId !== recipient.conversationId
    ? "active"
    : undefined;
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
