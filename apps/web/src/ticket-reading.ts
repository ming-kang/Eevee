import type { TicketId, TicketWorker } from "@eevee/protocol";
import { type BoardSelection, workerActivityState } from "./board.ts";

export function ticketWorkerSelection(id: TicketId, worker: TicketWorker): BoardSelection {
  const session = { id, workerId: worker.id };
  if (
    worker.failure ||
    worker.activity === "running" ||
    worker.activity === "queued" ||
    !worker.reply
  )
    return session;
  return { ...session, entryId: worker.reply.entryId };
}

const workerTier = { running: 0, queued: 0, failed: 0, replied: 1, idle: 1, closed: 2 };

export function orderTicketWorkers(workers: readonly TicketWorker[]): TicketWorker[] {
  return workers.toSorted(
    (a, b) =>
      workerTier[workerActivityState(a)] - workerTier[workerActivityState(b)] ||
      b.startedAt - a.startedAt,
  );
}

export function ticketWorkStats(workers: readonly TicketWorker[]) {
  let active = 0;
  let failed = 0;
  let closed = 0;
  for (const worker of workers) {
    const status = workerActivityState(worker);
    if (status === "queued" || status === "running") active += 1;
    if (status === "failed") failed += 1;
    if (status === "closed") closed += 1;
  }
  return {
    total: workers.length,
    open: workers.length - closed,
    active,
    failed,
    closed,
  };
}
