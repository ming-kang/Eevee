import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";

import {
  clipText,
  isClosedTicket,
  type SendTicketResponse,
  STEER_PREVIEW_CHARS,
  type TicketId,
  validateWithSchema,
  type WorkerTarget,
  WorkerTargetSchema,
} from "@eevee/protocol";
import {
  RouterDispatchEntry,
  type StoredWorker,
  type TicketReceipt,
  TicketSubmissionsDoc,
  WorkerRunDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { withdrawTicketNoticesInTx } from "./notice.ts";
import { nextRevision } from "./revision.ts";
import { findReceipt, retainReceipts, type SubmissionRequest } from "./submissions.ts";
import { readTicket } from "./ticket-ops.ts";
import { takePendingReplyInTx } from "./ticket-results.ts";
import {
  readStoredTicket,
  recordTicketRevision,
  requireTicketInTx,
  type TicketRevisionEvent,
} from "./ticket-store.ts";
import {
  awaitingFeedback,
  requireWorker,
  syncTicketActivity,
  workerConversationId,
} from "./ticket-workers.ts";
import { toTicket } from "./views.ts";
import type { WorkerLauncher } from "./worker-launcher.ts";
import { deliverWorkerInput, normalizeStartTarget, startWorker } from "./worker-start.ts";

type TicketSendOptions = { readonly callId: string; readonly taskId: number };

function parseTarget(target: WorkerTarget): WorkerTarget {
  if (target?.kind === "start" && typeof target.title === "string")
    return normalizeStartTarget(target);
  if (!validateWithSchema(WorkerTargetSchema, target).ok)
    throw new ProjectError(
      "invalid_request",
      "Start a Worker with a one-line title and optional profile and history, or send to a workerId.",
    );
  return target;
}

function dispatchRequest(target: WorkerTarget, content: string, taskId: number): SubmissionRequest {
  const identity =
    target.kind === "start"
      ? [target.kind, target.title, target.profile, target.history]
      : [target.kind, target.workerId];
  return {
    requestId: `router/${taskId}`,
    fingerprint: createHash("sha256")
      .update(JSON.stringify([content, ...identity]))
      .digest("hex"),
  };
}

function replayDispatch(receipts: readonly TicketReceipt[], request: SubmissionRequest) {
  const receipt = findReceipt(receipts, request);
  if (!receipt) return;
  return {
    workerId: receipt.workerId,
    dispatchNo: receipt.dispatchNo,
    ...(receipt.reported === true && { reported: true as const }),
  };
}

export async function sendTicket(
  harness: Harness,
  launcher: WorkerLauncher,
  id: TicketId,
  target: WorkerTarget,
  content: string,
  context: Context,
  options: TicketSendOptions,
): Promise<SendTicketResponse> {
  const normalized = parseTarget(target);
  if (typeof content !== "string" || !content.trim())
    throw new ProjectError("invalid_request", "Ticket message must not be empty.");
  const request = dispatchRequest(normalized, content, options.taskId);
  const before = await readStoredTicket(harness, id, context);
  const previous = await harness.snapshot(TicketSubmissionsDoc, id, context);
  const binding = replayDispatch(previous?.receipts ?? [], request);
  if (binding) return { ticket: await readTicket(harness, id, context), ...binding };
  if (normalized.kind === "start" && isClosedTicket(before))
    throw new ProjectError("ticket_busy", "Reopen the Ticket before starting another Worker.");
  const existing =
    normalized.kind === "send" ? requireWorker(before, normalized.workerId) : undefined;
  const plan =
    normalized.kind === "start"
      ? await launcher.planStart({ profile: normalized.profile ?? before.profile })
      : undefined;
  const handle =
    existing && (existing.status === "running" || awaitingFeedback(existing))
      ? await harness.conversation(workerConversationId(existing.id), context)
      : undefined;
  return harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, id);
    const submissions = await tx.doc(TicketSubmissionsDoc, id, null);
    const replay = replayDispatch(submissions.receipts, request);
    if (replay) return { ticket: toTicket(ticket), ...replay };
    const next = nextRevision(ticket);
    const now = next.updatedAt;
    function remember(worker: StoredWorker, reported = false) {
      const binding = {
        workerId: worker.id,
        dispatchNo: worker.dispatchNo,
        ...(reported && { reported: true as const }),
      };
      submissions.receipts = retainReceipts(submissions.receipts, {
        ...request,
        ...binding,
        createdAt: now,
      });
      return binding;
    }
    const recipient =
      normalized.kind === "send" ? requireWorker(ticket, normalized.workerId) : undefined;
    if (recipient?.status === "reported")
      return { ticket: toTicket(ticket), ...remember(recipient, true) };
    if (recipient && recipient.status !== "running" && !awaitingFeedback(recipient))
      throw new ProjectError(
        "ticket_busy",
        "This Worker has stopped or failed. Start a new Worker instead.",
      );
    if (
      ticket.status === "stopping" ||
      isClosedTicket(ticket) ||
      (ticket.lastCloseRevision ?? 0) > before.revision ||
      ticket.closedThrough !== before.closedThrough
    )
      throw new ProjectError(
        "ticket_busy",
        "Work stopped while this message was being prepared. Confirm the target and send again.",
      );
    let worker: StoredWorker;
    let event: TicketRevisionEvent;
    if (normalized.kind === "start") {
      if (!plan || (!normalized.profile && ticket.profile !== before.profile))
        throw new ProjectError("ticket_busy", `Ticket ${id} changed; send again.`);
      const from = ticket.status;
      worker = await startWorker(tx, ticket, normalized, plan, now);
      event = {
        type: "ticket.status",
        worker,
        data: { from, to: "running", workerTitle: worker.title },
      };
    } else {
      if (!recipient || !handle)
        throw new ProjectError("ticket_not_found", `Worker ${normalized.workerId} is unavailable.`);
      worker = recipient;
      if (awaitingFeedback(worker)) {
        await withdrawTicketNoticesInTx(tx, id, { workerId: worker.id });
        const state = await tx.doc(WorkerRunDoc, handle.id);
        state.editedPaths = await takePendingReplyInTx(tx, ticket, worker);
        worker.status = "running";
        delete worker.progress;
      }
      worker.updatedAt = now;
      event = {
        type: "run.steered",
        worker,
        data: { preview: clipText(content.trim(), STEER_PREVIEW_CHARS), by: "router" },
      };
    }
    await deliverWorkerInput(tx, worker, handle, ticket.specVersion, content);
    const binding = remember(worker);
    await recordTicketRevision(
      tx,
      ticket,
      [event, ...(await syncTicketActivity(tx, ticket, worker))],
      next,
    );
    await tx.appendEntry(RouterDispatchEntry, ROOT_CONVERSATION_ID, {
      data: {
        callId: options.callId,
        ticketId: ticket.id,
        workerId: worker.id,
        dispatchNo: worker.dispatchNo,
        text: content,
        at: now,
      },
    });
    return { ticket: toTicket(ticket), ...binding };
  }, context);
}
