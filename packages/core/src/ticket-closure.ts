import type { Tx } from "@earendil-works/pi-durable";
import {
  hasActiveRun,
  isClosedTicket,
  isWorking,
  type StopTicketRequest,
  type TicketId,
} from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, type TicketCloser, WorkerRunDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { EventDraft } from "./events.ts";
import { type TicketNoticeScope, withdrawTicketNoticesInTx } from "./notice.ts";
import { invalidateTicketQuestionsInTx } from "./question-ops.ts";
import type { Revision } from "./revision.ts";
import { settleWorkerInTx } from "./ticket-results.ts";
import { hasTicketWork, setTicketStatus } from "./ticket-store.ts";
import { requireWorker, workerConversationId } from "./ticket-workers.ts";

export async function reopenTicketInTx(tx: Tx, ticket: StoredTicket): Promise<EventDraft[]> {
  const from = ticket.status;
  if (from === "open") throw new ProjectError("invalid_request", "This Ticket is already open.");
  if (hasTicketWork(ticket))
    throw new ProjectError(
      "ticket_busy",
      `${ticket.id} is still stopping. Reopen it once its Workers and services have ended.`,
    );
  await setTicketStatus(tx, ticket, "open");
  return [{ type: "ticket.status", data: { from, to: "open" } }];
}

export async function blockTicketInTx(
  tx: Tx,
  ticket: StoredTicket,
  input: string,
): Promise<EventDraft[]> {
  const from = ticket.status;
  const reason = input.trim();
  if (isClosedTicket(ticket))
    throw new ProjectError("invalid_request", "Reopen the Ticket before marking it blocked.");
  if (hasTicketWork(ticket))
    throw new ProjectError(
      "ticket_busy",
      `Workers are still running on ${ticket.id}. Wait for them or stop them before marking it blocked.`,
    );
  if (ticket.blockedReason === reason) return [];
  await setTicketStatus(tx, ticket, "blocked");
  ticket.blockedReason = reason;
  return [{ type: "ticket.status", data: { from, to: "blocked", reason } }];
}

function stopTarget(ticket: StoredTicket, target: StopTicketRequest): StoredWorker | undefined {
  if ("allWorkers" in target) return;
  const worker = requireWorker(ticket, target.workerId);
  if (!hasActiveRun(worker) && worker.status !== "replied" && worker.status !== "stopped")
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

export async function closeTicketWorkInTx(tx: Tx, ticket: StoredTicket, at: number): Promise<void> {
  await withdrawTicketMessagesInTx(tx, ticket.id, at, "all");
  ticket.round++;
}

export async function stopTicketInTx(
  tx: Tx,
  ticket: StoredTicket,
  input: StopTicketRequest,
  by: TicketCloser,
  next: Revision,
): Promise<EventDraft[]> {
  const from = ticket.status;
  if (from === "done")
    throw new ProjectError("ticket_completed", "A completed Ticket cannot be stopped.");
  const target = stopTarget(ticket, input);
  if (from === "stopped" || target?.status === "stopped" || target?.status === "stopping")
    return [];
  const now = next.updatedAt;
  const events: EventDraft[] = [];
  if (target) {
    await withdrawTicketMessagesInTx(tx, ticket.id, now, { workerId: target.id });
  } else {
    await closeTicketWorkInTx(tx, ticket, now);
    await setTicketStatus(tx, ticket, "stopped");
    events.push({ type: "ticket.status", data: { from, to: "stopped" } });
  }
  for (const worker of target ? [target] : ticket.workers) {
    if (!isWorking(worker) && worker.status !== "replied") continue;
    const state = await tx.doc(WorkerRunDoc, workerConversationId(worker.id));
    const idle =
      (worker.status === "queued" || worker.status === "replied") &&
      state.runStartedAt === undefined &&
      !worker.activeTasks;
    state.stopBy = by;
    delete worker.reply;
    if (idle) {
      events.push(await settleWorkerInTx(tx, ticket, worker, state, now, { outcome: "stopped" }));
    } else {
      worker.status = "stopping";
      delete worker.endedAt;
      delete state.queue;
      delete state.question;
      events.push({ type: "run.stopping", worker, data: { by } });
    }
  }
  return events;
}
