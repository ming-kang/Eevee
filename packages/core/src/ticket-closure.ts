import type { Tx } from "@earendil-works/pi-durable";
import { isClosedTicket, type StopTicketRequest, type TicketId } from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, type TicketCloser, WorkerRunDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { type TicketNoticeScope, withdrawTicketNoticesInTx } from "./notice.ts";
import { invalidateTicketQuestionsInTx } from "./question-ops.ts";
import type { Revision } from "./revision.ts";
import { settleTicketRunInTx, takePendingReplyInTx } from "./ticket-results.ts";
import { setTicketStatus, type TicketRevisionEvent } from "./ticket-store.ts";
import {
  awaitingFeedback,
  hasActiveRun,
  latestDispatch,
  requireWorker,
  syncTicketActivity,
  workerConversationId,
} from "./ticket-workers.ts";

function archiveDispatches(ticket: StoredTicket): void {
  const last = latestDispatch(ticket);
  if (last) ticket.closedThrough = last.dispatchNo;
}

export async function reopenTicketInTx(
  tx: Tx,
  ticket: StoredTicket,
): Promise<TicketRevisionEvent[]> {
  const from = ticket.status;
  if (!isClosedTicket(ticket))
    throw new ProjectError(
      "invalid_request",
      "Only a completed or stopped Ticket can be reopened.",
    );
  await setTicketStatus(tx, ticket, "draft");
  archiveDispatches(ticket);
  delete ticket.acceptance;
  delete ticket.wholeStopRequested;
  return [{ type: "ticket.status", data: { from, to: "draft" } }];
}

function stopTarget(ticket: StoredTicket, target: StopTicketRequest): StoredWorker | undefined {
  if ("allWorkers" in target) return;
  const worker = requireWorker(ticket, target.workerId);
  if (!hasActiveRun(worker) && !awaitingFeedback(worker) && worker.status !== "stopped")
    throw new ProjectError("worker_not_running", "The selected Worker is no longer active.");
  return worker;
}

export async function withdrawTicketMessagesInTx(
  tx: Tx,
  ticketId: TicketId,
  now: number,
  scope: TicketNoticeScope,
): Promise<void> {
  await invalidateTicketQuestionsInTx(tx, ticketId, now, scope);
  await withdrawTicketNoticesInTx(tx, ticketId, scope);
}

export async function closeTicketWorkInTx(
  tx: Tx,
  ticket: StoredTicket,
  next: Revision,
): Promise<void> {
  await withdrawTicketMessagesInTx(tx, ticket.id, next.updatedAt, "all");
  ticket.lastCloseRevision = next.revision;
  archiveDispatches(ticket);
}

export async function stopTicketInTx(
  tx: Tx,
  ticket: StoredTicket,
  input: StopTicketRequest,
  by: TicketCloser,
  next: Revision,
): Promise<TicketRevisionEvent[]> {
  const from = ticket.status;
  if (from === "done")
    throw new ProjectError("ticket_completed", "A completed Ticket cannot be stopped.");
  const target = stopTarget(ticket, input);
  if (
    ticket.wholeStopRequested ||
    (target && (target.status === "stopped" || target.status === "stopping"))
  )
    return [];
  const now = next.updatedAt;
  if (target) {
    await withdrawTicketMessagesInTx(tx, ticket.id, now, { workerId: target.id });
  } else {
    await closeTicketWorkInTx(tx, ticket, next);
    ticket.wholeStopRequested = true;
  }
  const events: TicketRevisionEvent[] = [];
  for (const worker of target ? [target] : ticket.workers) {
    if (worker.status !== "running" && !awaitingFeedback(worker)) continue;
    const state = await tx.doc(WorkerRunDoc, workerConversationId(worker.id));
    state.stopBy = by;
    if (awaitingFeedback(worker)) {
      state.editedPaths = await takePendingReplyInTx(tx, ticket, worker);
      worker.status = "stopping";
    }
    if (
      (state.execution.kind === "queued" || state.execution.kind === "ended") &&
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
