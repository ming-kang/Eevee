import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationHandle,
  configure,
  type DocumentReader,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";

import {
  clipText,
  isClosedTicket,
  type SendTicketResponse,
  STEER_PREVIEW_CHARS,
  type TicketId,
  validateWithSchema,
  WorkerId,
  type WorkerTarget,
  WorkerTargetSchema,
} from "@eevee/protocol";
import {
  ProjectIndexDoc,
  RouterDispatchEntry,
  type StoredTicket,
  type StoredWorker,
  type TicketReceipt,
  TicketSubmissionsDoc,
  WorkerBindingDoc,
  WorkerRunDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { appendEvents, type TicketEventDraft, ticketEvent } from "./events.ts";
import { bumpRevision } from "./revision.ts";
import { assertFingerprint, retainReceipts, type SubmissionRequest } from "./submissions.ts";
import { readTicket, toTicket } from "./ticket-ops.ts";
import { readStoredTicket, requireTicketInTx, setTicketStatus } from "./ticket-store.ts";
import { latestDispatch, requireWorker, workerConversationId } from "./ticket-workers.ts";
import { SPEC_CHANGED_NOTE, workerInput } from "./worker-input.ts";
import type { WorkerLauncher, WorkerLaunchPlan } from "./worker-launcher.ts";

type TicketSendOptions = { readonly callId: string; readonly request: SubmissionRequest };

type NewWorkerTarget = Extract<WorkerTarget, { kind: "start" }>;

function parseTarget(target: WorkerTarget): WorkerTarget {
  const normalized =
    target?.kind === "start" && typeof target.title === "string"
      ? {
          ...target,
          title: target.title.trim(),
          history: target.history === undefined ? "ticket" : target.history,
        }
      : target;
  if (!validateWithSchema(WorkerTargetSchema, normalized).ok)
    throw new ProjectError(
      "invalid_message",
      "Start a Worker with a one-line title and optional profile and history, or send to a workerId.",
    );
  return normalized;
}

function boundRequest(target: WorkerTarget, request: SubmissionRequest): SubmissionRequest {
  const identity =
    target.kind === "start"
      ? [target.kind, target.title, target.profile, target.history]
      : [target.kind, target.workerId];
  return {
    requestId: request.requestId,
    fingerprint: createHash("sha256")
      .update(JSON.stringify([request.fingerprint, ...identity]))
      .digest("hex"),
  };
}

function lookupReceipt(receipts: readonly TicketReceipt[], request: SubmissionRequest) {
  const receipt = receipts.find((item) => item.requestId === request.requestId);
  if (!receipt) return;
  assertFingerprint(receipt, request.fingerprint);
  return {
    workerId: receipt.workerId,
    dispatchNo: receipt.dispatchNo,
    ...(receipt.reported === true && { reported: true as const }),
  };
}

async function submittedTicket(
  reader: DocumentReader,
  id: TicketId,
  target: WorkerTarget,
  request: SubmissionRequest,
  context: Context,
): Promise<SendTicketResponse | undefined> {
  const previous = await reader.snapshot(TicketSubmissionsDoc, id, context);
  const binding =
    previous && lookupReceipt(previous.receipts, boundRequest(parseTarget(target), request));
  if (binding) return { ticket: await readTicket(reader, id, context), ...binding };
}

async function startWorker(
  tx: Tx,
  ticket: StoredTicket,
  target: NewWorkerTarget,
  plan: WorkerLaunchPlan,
  now: number,
): Promise<StoredWorker> {
  const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
  await configure(tx, conversation.id, plan.agent);
  const worker: StoredWorker = {
    id: WorkerId.from(conversation.id),
    dispatchNo: (latestDispatch(ticket)?.dispatchNo ?? 0) + 1,
    status: "running",
    phase: "queued",
    title: target.title,
    history: target.history ?? "ticket",
    cwd: plan.cwd,
    activeTasks: 0,
    ...(plan.profileId && { profile: plan.profileId }),
    ...(plan.model && { model: plan.model }),
    startedAt: now,
    updatedAt: now,
  };
  ticket.workers.push(worker);
  (await tx.doc(WorkerBindingDoc, worker.id, null)).ticketId = ticket.id;
  await setTicketStatus(tx, ticket, "running");
  return worker;
}

async function deliver(
  tx: Tx,
  worker: StoredWorker,
  handle: ConversationHandle | undefined,
  specVersion: number,
  input: string,
) {
  const conversationId = workerConversationId(worker.id);
  const state = await tx.doc(WorkerRunDoc, conversationId);
  if (handle) {
    const live = await tx.doc(LiveDoc, conversationId);
    if (live.runFailure && !live.run)
      throw new ProjectError("ticket_busy", "This Worker has failed. Start a new Worker instead.");
    delete state.outcome;
    delete state.pendingSpecChange;
    if (state.execution.kind === "waiting") {
      state.resumeTaskId = state.execution.taskId;
      state.execution = { kind: "running" };
      delete worker.phase;
    }
    if (live.run) {
      const note = state.specVersionRead === specVersion ? undefined : SPEC_CHANGED_NOTE;
      await handle.admit(tx, workerInput(input, note));
      return;
    }
  }
  if (state.execution.kind === "queued") {
    state.execution.inputs.push(input);
  } else {
    const index = await tx.doc(ProjectIndexDoc);
    index.nextTicketQueueSeq = (index.nextTicketQueueSeq ?? 0) + 1;
    state.execution = { kind: "queued", seq: index.nextTicketQueueSeq, inputs: [input] };
  }
}

export async function sendTicket(
  harness: Harness,
  launcher: WorkerLauncher,
  ticketId: TicketId,
  target: WorkerTarget,
  content: string,
  context: Context,
  options: TicketSendOptions,
): Promise<SendTicketResponse> {
  const normalized = parseTarget(target);
  if (typeof content !== "string" || !content.trim())
    throw new ProjectError("invalid_message", "Ticket message must not be empty.");
  const id = ticketId;
  const before = await readStoredTicket(harness, id, context);
  const previous = await submittedTicket(harness, id, target, options.request, context);
  if (previous) return previous;
  if (normalized.kind === "start" && isClosedTicket(before))
    throw new ProjectError("ticket_busy", "Reopen the Ticket before starting another Worker.");
  const existing =
    normalized.kind === "send" ? requireWorker(before, normalized.workerId) : undefined;
  const plan =
    normalized.kind === "start"
      ? await launcher.planStart({ profile: normalized.profile ?? before.profile })
      : undefined;
  const handle =
    existing?.status === "running"
      ? await harness.conversation(workerConversationId(existing.id), context)
      : undefined;
  const request = boundRequest(normalized, options.request);
  return harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, id);
    const submissions = await tx.doc(TicketSubmissionsDoc, id, null);
    const replay = lookupReceipt(submissions.receipts, request);
    if (replay) return { ticket: toTicket(ticket), ...replay };
    const now = Date.now();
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
    if (recipient?.status === "review" || recipient?.status === "blocked")
      return { ticket: toTicket(ticket), ...remember(recipient, true) };
    if (recipient && recipient.status !== "running")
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
    let event: TicketEventDraft;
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
      worker.updatedAt = now;
      event = {
        type: "run.steered",
        worker,
        data: { preview: clipText(content.trim(), STEER_PREVIEW_CHARS), by: "router" },
      };
    }
    await deliver(tx, worker, handle, ticket.specVersion, content);
    const binding = remember(worker);
    bumpRevision(ticket, now);
    await appendEvents(tx, [ticketEvent(ticket, event, { revised: true })]);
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
