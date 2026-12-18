import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { type StoredTicket, type StoredWorker, type TicketCloser, WorkerRunDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { TicketEventDraft } from "./events.ts";
import { invalidateTicketReportsInTx, type TicketNoticeScope } from "./notice.ts";
import { invalidateTicketQuestionsInTx } from "./question-ops.ts";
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

export async function withdrawTicketMessagesInTx(
  tx: Tx,
  ticketId: string,
  now: number,
  scope: TicketNoticeScope,
): Promise<void> {
  await invalidateTicketQuestionsInTx(tx, ticketId, now, scope);
  for (const submission of await invalidateTicketReportsInTx(tx, ticketId, scope)) {
    tx.settleSubmission(submission, { status: "unanswered", reason: "invalidated" });
  }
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
  await withdrawTicketMessagesInTx(tx, ticket.id, now, input);
  if (!target) ticket.wholeStopRequested = true;
  const events: TicketEventDraft[] = [];
  for (const worker of target ? [target] : ticket.workers) {
    if (worker.status !== "running") continue;
    const state = await tx.doc(WorkerRunDoc, worker.conversationId as ConversationId);
    state.stopBy = by;
    if (
      state.execution.kind === "queued" &&
      state.runStartedAt === undefined &&
      !worker.activeTasks
    ) {
      const ended = await settleTicketRunInTx(tx, ticket, worker, state, now, {
        outcome: "stopped",
      });
      events.push(ended);
    } else {
      state.execution = { kind: "stopping" };
      delete worker.phase;
      worker.status = "stopping";
      worker.updatedAt = now;
    }
  }
  const changes = await syncTicketActivity(tx, ticket, target);
  if (!changes.length && !events.length)
    changes.push({ type: "ticket.status", worker: target, data: { from, to: ticket.status } });
  return [...changes, ...events];
}
