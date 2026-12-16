import type {
  SendMessageRequest,
  Ticket,
  TicketWorker,
  TicketWorkerProgress,
  UpdateTicketRequest,
} from "@eevee/protocol";
import { isClosedTicket } from "@eevee/protocol";

export type TicketRecipient =
  | { readonly kind: "router" }
  | { readonly kind: "new" }
  | { readonly kind: "worker"; readonly conversationId: number };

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

export function ticketStopRequest(ticket: Ticket) {
  return ticket.status === "running" || (ticket.activeTasks > 0 && ticket.status !== "stopping")
    ? ({ status: "stopped", allWorkers: true, expectedRevision: ticket.revision } as const)
    : undefined;
}

export function workerSendBlock(
  ticket: Ticket,
  recipient: TicketRecipient,
):
  | "missing"
  | "ticket-closed"
  | "ticket-stopping"
  | "worker-stopping"
  | "worker-ended"
  | undefined {
  if (recipient.kind === "router") return undefined;
  const selected = selectedTicketWorker(ticket.workers, recipient);
  if (recipient.kind === "worker" && !selected) return "missing";
  if (ticket.status === "stopping") return "ticket-stopping";
  if (isClosedTicket(ticket)) return "ticket-closed";
  if (selected?.status === "stopping") return "worker-stopping";
  return selected && selected.status !== "running" ? "worker-ended" : undefined;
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

const WORKER_TITLE_CHARS = 80;

function conciseWorkerTitle(line: string): string {
  const trimmed = line.trim();
  const characters = Array.from(trimmed);
  if (characters.length <= WORKER_TITLE_CHARS) return trimmed;
  return `${characters
    .slice(0, WORKER_TITLE_CHARS - 1)
    .join("")
    .trimEnd()}…`;
}

export function newWorkerTitle(instructions: string): string {
  const firstLine = instructions.trim().split(/[\r\n\u2028\u2029]/, 1)[0] ?? "";
  return conciseWorkerTitle(firstLine);
}

export function ticketWorkerTarget(
  recipient: Exclude<TicketRecipient, { readonly kind: "router" }>,
  instructions = "",
  profile?: string,
) {
  if (recipient.kind === "worker")
    return { kind: "send" as const, conversationId: recipient.conversationId };
  return {
    kind: "start" as const,
    title: newWorkerTitle(instructions),
    ...(profile ? { profile } : {}),
  };
}

export function ensureTicketMessageSent(
  response: { readonly reportId?: string },
  reportSubmitted: (reportId: string) => Error,
) {
  if (response.reportId) throw reportSubmitted(response.reportId);
}

export function routerTicketMessage(ticketId: string, input: SendMessageRequest) {
  return { ...input, ticket: { ticketId } };
}
