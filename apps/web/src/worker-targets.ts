import { isClosedTicket, type Ticket, type TicketWorker } from "@eevee/protocol";
import { failureSection } from "./run-feedback.ts";

export function canCloseWorker(worker: Pick<TicketWorker, "closedAt">) {
  return worker.closedAt === undefined;
}

export function canCloseTicket(ticket: Ticket) {
  return !isClosedTicket(ticket) && ticket.workers.every((worker) => worker.closedAt !== undefined);
}

export function canContinueTicket(ticket: Ticket) {
  return !isClosedTicket(ticket);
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
