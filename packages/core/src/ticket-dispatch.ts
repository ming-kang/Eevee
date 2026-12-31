import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { configure, type Harness, ROOT_CONVERSATION_ID, type Tx } from "@earendil-works/pi-durable";
import { canonicalJson } from "@eevee/agent";
import {
  isClosedTicket,
  type SendTicketResponse,
  type TicketId,
  validateWithSchema,
  WorkerId,
  type WorkerTarget,
  WorkerTargetSchema,
} from "@eevee/protocol";
import { submitInput } from "./agent-input.ts";
import {
  AgentScheduleDoc,
  RouterDispatchEntry,
  type StoredWorker,
  type TicketRecord,
  WorkerRunDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { expectReply } from "./reply-batches.ts";
import { type ProjectFiles, saveDispatchTargets } from "./router-files.ts";
import { ticketTaskCountsInTx } from "./task-events.ts";
import {
  readStoredTicket,
  requireTicketInTx,
  requireTicketRecordInTx,
  requireWorkerInTx,
  touchWorker,
} from "./ticket-store.ts";
import { requireWorker, workerConversationId } from "./ticket-workers.ts";
import { toTicket, workerActivitiesInTx } from "./views.ts";
import type { WorkerLauncher, WorkerLaunchPlan } from "./worker-launcher.ts";

type NewWorkerTarget = Extract<WorkerTarget, { kind: "start" }>;

function parseTarget(target: WorkerTarget): WorkerTarget {
  const normalized =
    target?.kind === "start" && typeof target.title === "string"
      ? { ...target, title: target.title.trim() }
      : target;
  if (!validateWithSchema(WorkerTargetSchema, normalized).ok)
    throw new ProjectError(
      "invalid_request",
      "Start a Worker with a one-line title and a configured profile, or send to a workerId.",
    );
  return normalized;
}

function dispatchFingerprint(ticketId: TicketId, target: WorkerTarget, content: string): string {
  return createHash("sha256").update(canonicalJson({ ticketId, target, content })).digest("hex");
}

async function receiptWorkerInTx(
  tx: Tx,
  id: TicketId,
  requestId: string,
  fingerprint: string,
): Promise<WorkerId | undefined> {
  const receipt = await tx.submissionByRequest(ROOT_CONVERSATION_ID, requestId);
  if (!receipt) return undefined;
  if (receipt.type !== "write" || receipt.status !== "done")
    throw new ProjectError("internal_error", `Dispatch receipt ${requestId} is incomplete.`);
  const entry = await tx.entry(receipt.entry);
  if (!RouterDispatchEntry.is(entry))
    throw new ProjectError(
      "internal_error",
      `Dispatch receipt ${requestId} has no dispatch entry.`,
    );
  if (entry.data.ticketId !== id || entry.data.fingerprint !== fingerprint)
    throw new ProjectError(
      "idempotency_mismatch",
      `Request ${requestId} was already used for another Worker dispatch.`,
    );
  return entry.data.workerId;
}

async function dispatchResponseInTx(
  tx: Tx,
  id: TicketId,
  workerId: WorkerId,
): Promise<SendTicketResponse> {
  const ticket = await requireTicketInTx(tx, id);
  return {
    ticket: toTicket(
      ticket,
      await workerActivitiesInTx(tx, ticket),
      await ticketTaskCountsInTx(tx, ticket),
    ),
    workerId,
  };
}

async function startWorker(
  tx: Tx,
  ticket: TicketRecord,
  target: NewWorkerTarget,
  plan: WorkerLaunchPlan,
  now: number,
): Promise<WorkerId> {
  const conversation = await tx.createConversation({
    ownership: { kind: "ownerless" },
  });
  await configure(tx, conversation.id, plan.agent);
  const worker: StoredWorker = {
    id: WorkerId.from(conversation.id),
    title: target.title,
    cwd: plan.cwd,
    profile: plan.profileId,
    model: plan.model,
    startedAt: now,
    updatedAt: now,
  };
  ticket.workerIds.push(worker.id);
  const run = await tx.doc(WorkerRunDoc, conversation.id);
  run.ticketId = ticket.id;
  run.worker = worker;
  return worker.id;
}

export async function sendTicket(
  harness: Harness,
  launcher: WorkerLauncher,
  id: TicketId,
  target: WorkerTarget,
  content: string,
  taskId: number,
  context: Context,
  files?: ProjectFiles,
): Promise<SendTicketResponse> {
  const normalized = parseTarget(target);
  if (typeof content !== "string" || !content.trim())
    throw new ProjectError("invalid_request", "Ticket message must not be empty.");
  const requestId = `eevee.worker-input:${taskId}`;
  const fingerprint = dispatchFingerprint(id, normalized, content);

  const replay = await harness.commit(async (tx) => {
    const workerId = await receiptWorkerInTx(tx, id, requestId, fingerprint);
    return workerId === undefined ? undefined : dispatchResponseInTx(tx, id, workerId);
  }, context);
  if (replay) return replay;

  const before = await readStoredTicket(harness, id, context);
  if (normalized.kind === "start" && isClosedTicket(before))
    throw new ProjectError("ticket_busy", `Ticket ${id} is closed.`);
  const existing =
    normalized.kind === "send" ? requireWorker(before, normalized.workerId) : undefined;
  if (existing?.closedAt !== undefined)
    throw new ProjectError(
      "ticket_busy",
      `Worker ${existing.id} is closed and cannot receive messages.`,
    );
  const plan =
    normalized.kind === "start" ? await launcher.planStart(normalized.profile) : undefined;
  const targets = await files?.prepare(content);
  const conversation = existing
    ? await harness.conversation(workerConversationId(existing.id), context)
    : undefined;
  return harness.commit(async (tx) => {
    const replayWorkerId = await receiptWorkerInTx(tx, id, requestId, fingerprint);
    if (replayWorkerId !== undefined) return dispatchResponseInTx(tx, id, replayWorkerId);

    await saveDispatchTargets(tx, requestId, targets);
    const now = Date.now();
    let workerId: WorkerId;
    if (normalized.kind === "start") {
      const record = await requireTicketRecordInTx(tx, id);
      if (isClosedTicket(record)) throw new ProjectError("ticket_busy", `Ticket ${id} is closed.`);
      if (!plan)
        throw new ProjectError("ticket_busy", `Worker launch plan for ${id} is unavailable.`);
      workerId = await startWorker(tx, record, normalized, plan, now);
      (await tx.doc(AgentScheduleDoc)).items.push({
        kind: "assignment",
        conversationId: workerConversationId(workerId),
        requestId,
        content,
      });
    } else {
      const { worker } = await requireWorkerInTx(tx, normalized.workerId, id);
      if (!conversation || worker.closedAt !== undefined)
        throw new ProjectError(
          "ticket_busy",
          `Worker ${worker.id} is closed and cannot receive messages.`,
        );
      await submitInput(tx, conversation, {
        conversationId: conversation.id,
        requestId,
        content,
        kind: "message",
      });
      touchWorker(worker, now);
      workerId = worker.id;
    }
    await expectReply(tx, id, workerId, requestId);
    const dispatch = await tx.appendEntry(RouterDispatchEntry, ROOT_CONVERSATION_ID, {
      data: { ticketId: id, workerId, text: content, at: now, fingerprint },
    });
    await tx.createSubmission({
      type: "write",
      status: "done",
      conversationId: ROOT_CONVERSATION_ID,
      requestId,
      entry: dispatch.id,
    });
    return dispatchResponseInTx(tx, id, workerId);
  }, context);
}
