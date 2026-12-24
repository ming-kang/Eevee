import {
  isClosedTicket,
  isStuckTicket,
  type StopTicketRequest,
  type Ticket,
  type TicketWorker,
  type TicketWorkerProgress,
} from "@eevee/protocol";
import { workerStatusLabel } from "./board.ts";
import type { LocaleKey } from "./i18n-core.ts";
import { failureSection } from "./run-feedback.ts";

const FEEDBACK_STATUSES: ReadonlySet<TicketWorker["status"]> = new Set([
  "running",
  "review",
  "blocked",
]);

export function workerStopRequest(
  ticket: Ticket,
  target: Pick<TicketWorker, "id">,
): StopTicketRequest | undefined {
  const worker = ticket.workers.find((item) => item.id === target.id);
  return !isClosedTicket(ticket) &&
    ticket.status !== "stopping" &&
    worker &&
    FEEDBACK_STATUSES.has(worker.status)
    ? { status: "stopped", workerId: worker.id }
    : undefined;
}

export function ticketStopRequest(ticket: Ticket): StopTicketRequest | undefined {
  if (isClosedTicket(ticket) || ticket.status === "stopping") return undefined;
  return ticket.status === "running" ||
    ticket.activeTasks > 0 ||
    ticket.workers.some((worker) => FEEDBACK_STATUSES.has(worker.status))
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
  return isClosedTicket(ticket) || isStuckTicket(ticket);
}

export function workerHasReport({ status }: Pick<TicketWorker, "status">) {
  return status === "reported";
}

export function workerOutcome(
  _ticket: Pick<Ticket, "closedThrough">,
  worker: TicketWorker,
): { status: TicketWorker["status"]; label: LocaleKey } {
  return { status: worker.status, label: workerStatusLabel(worker) };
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

export type WorkerThread = {
  latest: TicketWorker;
  earlier: TicketWorker[];
  continues: TicketWorker | undefined;
};

export function workerThreads(workers: readonly TicketWorker[]): WorkerThread[] {
  const byId = new Map(workers.map((worker) => [worker.id, worker]));
  const before = ({ continues }: TicketWorker) => continues && byId.get(continues);
  const threads: WorkerThread[] = [];
  for (const latest of workers.toSorted((left, right) => right.dispatchNo - left.dispatchNo)) {
    if (!byId.delete(latest.id)) continue;
    const earlier: TicketWorker[] = [];
    let oldest = latest;
    for (let next = before(latest); next; next = before(next)) {
      byId.delete(next.id);
      earlier.push(next);
      oldest = next;
    }
    threads.push({
      latest,
      earlier,
      continues: workers.find(({ id }) => id === oldest.continues),
    });
  }
  return threads;
}

export function workerDisplayName(
  worker: Pick<TicketWorker, "id" | "title"> | TicketWorkerProgress,
) {
  return `${"workerId" in worker ? worker.workerId : worker.id} · ${worker.title}`;
}
