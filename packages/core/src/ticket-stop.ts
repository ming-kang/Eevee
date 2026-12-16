import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { type StoredTicket, type StoredWorker, type TicketCloser, WorkerRunDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { TicketEventDraft } from "./events.ts";
import type { TicketNoticeScope } from "./notice.ts";
import { settleTicketRunInTx } from "./ticket-results.ts";
import { hasActiveRun, requireWorker, syncTicketActivity } from "./ticket-workers.ts";

export type StopTarget = Exclude<TicketNoticeScope, "deleted">;

function stopTarget(ticket: StoredTicket, target: StopTarget): StoredWorker | undefined {
  if (target === "all") return;
  const { conversationId, run } = target;
  const worker = requireWorker(ticket, conversationId);
  if (worker.n !== run || (!hasActiveRun(worker) && worker.status !== "stopped"))
    throw new ProjectError("ticket_busy", "The selected Worker run is no longer active.");
  return worker;
}

export async function stopTicketInTx(
  tx: Tx,
  ticket: StoredTicket,
  input: StopTarget,
  by: TicketCloser,
  now: number,
): Promise<TicketEventDraft[]> {
  const from = ticket.status;
  if (from === "done")
    throw new ProjectError("invalid_message", "A completed Ticket cannot be stopped.");
  const target = stopTarget(ticket, input);
  if (ticket.wholeStopRequested || (target && target.status !== "running")) return [];
  if (!target) ticket.wholeStopRequested = true;
  const events: TicketEventDraft[] = [];
  for (const worker of target ? [target] : ticket.workers) {
    if (worker.status !== "running") continue;
    const state = await tx.doc(WorkerRunDoc, worker.conversationId as ConversationId);
    state.stopBy = by;
    if (
      state.pendingPrompt !== undefined &&
      state.runStartedAt === undefined &&
      !worker.activeTasks
    ) {
      events.push(
        await settleTicketRunInTx(tx, ticket, worker, state, now, { outcome: "stopped" }),
      );
    } else {
      worker.status = "stopping";
      worker.updatedAt = now;
    }
  }
  const changes = syncTicketActivity(ticket, target);
  if (!changes.length && !events.length)
    changes.push({ type: "ticket.status", worker: target, data: { from, to: ticket.status } });
  return [...changes, ...events];
}
