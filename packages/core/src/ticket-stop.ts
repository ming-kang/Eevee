import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import type { UpdateTicketRequest } from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, type TicketCloser, WorkerRunDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { TicketEventDraft } from "./events.ts";
import { settleTicketRunInTx } from "./ticket-results.ts";
import { hasActiveRun, requireWorker, syncTicketActivity } from "./ticket-workers.ts";

function stopTarget(ticket: StoredTicket, input: UpdateTicketRequest): StoredWorker | undefined {
  const { conversationId, run, allWorkers } = input;
  if (allWorkers === true && conversationId === undefined && run === undefined) return;
  if (allWorkers !== undefined || conversationId === undefined || run === undefined)
    throw new ProjectError(
      "invalid_message",
      "Stop a Worker with conversationId and run, or explicitly set allWorkers=true.",
    );
  const worker = requireWorker(ticket, conversationId);
  if (worker.n !== run || (!hasActiveRun(worker) && worker.status !== "stopped"))
    throw new ProjectError("ticket_busy", "The selected Worker run is no longer active.");
  return worker;
}

export async function closeTicketInTx(
  tx: Tx,
  ticket: StoredTicket,
  input: UpdateTicketRequest,
  by: TicketCloser,
  now: number,
): Promise<TicketEventDraft[]> {
  const from = ticket.status;
  if (input.status !== "stopped") {
    if (
      input.conversationId !== undefined ||
      input.run !== undefined ||
      input.allWorkers !== undefined
    )
      throw new ProjectError("invalid_message", "A stop target is only valid with status=stopped.");
    if (input.status !== "done" || from === "done") return [];
    if (ticket.activeTasks || ticket.status === "stopping" || ticket.workers.some(hasActiveRun))
      throw new ProjectError(
        "ticket_busy",
        "Wait for Workers and background tasks to finish or explicitly stop them before accepting this Ticket.",
      );
    delete ticket.wholeStopRequested;
    ticket.status = "done";
    return [{ type: "ticket.status", data: { from, to: "done" } }];
  }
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
      !Object.keys(worker.activeTaskRuns ?? {}).length
    ) {
      events.push(await settleTicketRunInTx(tx, ticket, worker, state, now, "stopped"));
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
