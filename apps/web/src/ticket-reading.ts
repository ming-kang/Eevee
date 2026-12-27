import type { TicketWorker } from "@eevee/protocol";
import { workerActivityState } from "./board.ts";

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
