import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationHandle,
  configure,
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
  specChangedNote,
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
import { withdrawTicketNoticesInTx } from "./notice.ts";
import { nextRevision } from "./revision.ts";
import { findReceipt, retainReceipts, type SubmissionRequest } from "./submissions.ts";
import { reopenTicketInTx } from "./ticket-closure.ts";
import { readTicket } from "./ticket-ops.ts";
import { takePendingReplyInTx } from "./ticket-results.ts";
import {
  readStoredTicket,
  recordTicketRevision,
  requireTicketInTx,
  setTicketStatus,
  type TicketRevisionEvent,
} from "./ticket-store.ts";
import {
  awaitingFeedback,
  latestDispatch,
  requireWorker,
  syncTicketActivity,
  workerConversationId,
} from "./ticket-workers.ts";
import { toTicket } from "./views.ts";
import { workerInput } from "./worker-input.ts";
import type { WorkerLauncher, WorkerLaunchPlan } from "./worker-launcher.ts";

type TicketSendOptions = { readonly callId: string; readonly taskId: number };

function parseTarget(target: WorkerTarget): WorkerTarget {
  const normalized =
    target?.kind === "start" && typeof target.title === "string"
      ? { ...target, title: target.title.trim(), history: target.history ?? "ticket" }
      : target;
  if (!validateWithSchema(WorkerTargetSchema, normalized).ok)
    throw new ProjectError(
      "invalid_request",
      "Start a Worker with a one-line title and optional profile and history, or send to a workerId.",
    );
  return normalized;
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
  return { workerId: receipt.workerId, dispatchNo: receipt.dispatchNo };
}

async function rememberedConversation(tx: Tx, worker: StoredWorker) {
  const conversationId = workerConversationId(worker.id);
  const { assignmentEntryId } = await tx.doc(WorkerRunDoc, conversationId);
  const latest = await tx.latestEntryId(conversationId);
  if (assignmentEntryId === undefined || latest === undefined)
    throw new ProjectError(
      "ticket_busy",
      `${worker.id} never started, so it has nothing to continue. Start a new Worker instead.`,
    );
  return tx.forkConversation(conversationId, latest, { ownership: { kind: "ownerless" } });
}

async function startWorker(
  tx: Tx,
  ticket: StoredTicket,
  target: Pick<StoredWorker, "title" | "history">,
  plan: WorkerLaunchPlan,
  now: number,
  previous?: StoredWorker,
): Promise<StoredWorker> {
  const conversation = previous
    ? await rememberedConversation(tx, previous)
    : await tx.createConversation({ ownership: { kind: "ownerless" } });
  await configure(tx, conversation.id, plan.agent);
  const worker: StoredWorker = {
    id: WorkerId.from(conversation.id),
    dispatchNo: (latestDispatch(ticket)?.dispatchNo ?? 0) + 1,
    status: "running",
    phase: "queued",
    title: target.title,
    history: target.history ?? "ticket",
    ...(previous && { continues: previous.id }),
    cwd: plan.cwd,
    activeTasks: 0,
    profile: plan.profileId,
    model: plan.model,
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
  let inputs = [input];
  if (handle) {
    const live = await tx.doc(LiveDoc, conversationId);
    if (live.runFailure && !live.run)
      throw new ProjectError("ticket_busy", "This Worker has failed. Start a new Worker instead.");
    delete state.outcome;
    delete state.pendingSpecChange;
    if (state.execution.kind === "waiting") {
      state.resumeTaskId = state.execution.taskId;
    }
    if (live.run) {
      const note =
        state.specVersionRead === specVersion
          ? undefined
          : specChangedNote(state.specVersionRead, specVersion);
      await handle.admit(tx, workerInput(input, note));
      if (state.execution.kind !== "waiting") return;
      inputs = [];
    }
  }
  if (state.execution.kind === "queued") {
    state.execution.inputs.push(input);
  } else {
    const index = await tx.doc(ProjectIndexDoc);
    index.nextTicketQueueSeq = (index.nextTicketQueueSeq ?? 0) + 1;
    worker.phase = "queued";
    state.execution = { kind: "queued", seq: index.nextTicketQueueSeq, inputs };
  }
}

function canReceive(worker: StoredWorker): boolean {
  return worker.status === "running" || awaitingFeedback(worker);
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
  for (;;) {
    const sent = await trySend(harness, launcher, id, normalized, content, context, options);
    if (sent) return sent;
    context.abortSignal?.throwIfAborted();
  }
}

async function trySend(
  harness: Harness,
  launcher: WorkerLauncher,
  id: TicketId,
  normalized: WorkerTarget,
  content: string,
  context: Context,
  options: TicketSendOptions,
): Promise<SendTicketResponse | undefined> {
  const request = dispatchRequest(normalized, content, options.taskId);
  const before = await readStoredTicket(harness, id, context);
  const previous = await harness.snapshot(TicketSubmissionsDoc, id, context);
  const binding = replayDispatch(previous?.receipts ?? [], request);
  if (binding) return { ticket: await readTicket(harness, id, context), ...binding };
  const existing =
    normalized.kind === "send" ? requireWorker(before, normalized.workerId) : undefined;
  const reachable = existing !== undefined && canReceive(existing);
  const resumesAccepted = existing !== undefined && before.status === "done";
  if (!reachable && isClosedTicket(before) && !resumesAccepted)
    throw new ProjectError(
      "ticket_busy",
      `Reopen ${id} before starting or continuing a Worker on it.`,
    );
  const plan = reachable
    ? undefined
    : await launcher.planStart({
        profile:
          (normalized.kind === "start" ? normalized.profile : existing?.profile) ?? before.profile,
        cwd: existing?.cwd,
      });
  const handle = reachable
    ? await harness.conversation(workerConversationId(existing.id), context)
    : undefined;
  return harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, id);
    const submissions = await tx.doc(TicketSubmissionsDoc, id, null);
    const replay = replayDispatch(submissions.receipts, request);
    if (replay) return { ticket: toTicket(ticket), ...replay };
    const next = nextRevision(ticket);
    const now = next.updatedAt;
    function remember(worker: StoredWorker) {
      const binding = { workerId: worker.id, dispatchNo: worker.dispatchNo };
      submissions.receipts = retainReceipts(submissions.receipts, {
        ...request,
        ...binding,
        createdAt: now,
      });
      return binding;
    }
    const assignment =
      normalized.kind === "start" ? normalized : requireWorker(ticket, normalized.workerId);
    const recipient = "id" in assignment ? assignment : undefined;
    if (recipient?.status === "stopping")
      throw new ProjectError(
        "ticket_busy",
        `${recipient.id} is still stopping. Send again once it has stopped.`,
      );
    if (recipient && canReceive(recipient) !== reachable) return;
    if (
      ticket.status === "stopping" ||
      (isClosedTicket(ticket) && !resumesAccepted) ||
      (ticket.lastCloseRevision ?? 0) > before.revision ||
      ticket.closedThrough !== before.closedThrough
    )
      throw new ProjectError(
        "ticket_busy",
        "Work stopped while this message was being prepared. Confirm the target and send again.",
      );
    const reopened = isClosedTicket(ticket) ? await reopenTicketInTx(tx, ticket) : [];
    let worker: StoredWorker;
    let event: TicketRevisionEvent;
    if (plan) {
      if (normalized.kind === "start" && !normalized.profile && ticket.profile !== before.profile)
        throw new ProjectError("ticket_busy", `Ticket ${id} changed; send again.`);
      const from = ticket.status;
      worker = await startWorker(tx, ticket, assignment, plan, now, recipient);
      event = {
        type: "ticket.status",
        worker,
        data: { from, to: "running", workerTitle: worker.title },
      };
    } else {
      if (!recipient || !handle)
        throw new ProjectError("ticket_not_found", "This Worker is unavailable.");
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
    await deliver(tx, worker, handle, ticket.specVersion, content);
    const binding = remember(worker);
    await recordTicketRevision(
      tx,
      ticket,
      [...reopened, event, ...(await syncTicketActivity(tx, ticket, worker))],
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
