import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationHandle,
  type ConversationId,
  configure,
  type DocumentReader,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
  type UserInput,
} from "@earendil-works/pi-durable";
import {
  clipText,
  formatReportId,
  isClosedTicket,
  parseFilePart,
  type SendTicketResponse,
  STEER_PREVIEW_CHARS,
  validateWithSchema,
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
  type WorkerInput,
  WorkerRunDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { appendEvents, type TicketEventDraft, ticketEvent } from "./events.ts";
import { bumpRevision } from "./revision.ts";
import {
  assertFingerprint,
  type MessageSendOptions,
  retainReceipts,
  type SubmissionRequest,
} from "./submissions.ts";
import { readStoredTicket, readTicket, requireTicketInTx, toTicket } from "./ticket-ops.ts";
import { latestDispatch, requireWorker } from "./ticket-workers.ts";
import { SPEC_CHANGED_NOTE, workerInput } from "./worker-input.ts";
import type { WorkerLauncher, WorkerLaunchPlan } from "./worker-launcher.ts";

export type TicketSendOptions = MessageSendOptions &
  ({ readonly by: "user" } | { readonly by: "router"; readonly callId: string });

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
      "Start a Worker with a one-line title and optional profile and history, or send to a conversationId.",
    );
  return normalized;
}

function boundRequest(target: WorkerTarget, request: SubmissionRequest): SubmissionRequest {
  const identity =
    target.kind === "start"
      ? [target.kind, target.title, target.profile, target.history]
      : [target.kind, target.conversationId];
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
    conversationId: receipt.conversationId,
    run: receipt.run,
    ...(receipt.reportId && { reportId: receipt.reportId }),
  };
}

export async function submittedTicket(
  reader: DocumentReader,
  id: string,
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
    activeTasks: 0,
    n: (latestDispatch(ticket)?.n ?? 0) + 1,
    status: "running",
    title: target.title,
    history: target.history ?? "ticket",
    conversationId: conversation.id,
    cwd: plan.cwd,
    ...(plan.profileId && { profile: plan.profileId }),
    ...(plan.model && { model: plan.model }),
    startedAt: now,
    updatedAt: now,
  };
  ticket.workers.push(worker);
  ticket.status = "running";
  return worker;
}

async function deliver(
  tx: Tx,
  worker: StoredWorker,
  handle: ConversationHandle | undefined,
  specVersion: number,
  input: WorkerInput,
  mode: TicketSendOptions["mode"],
) {
  const conversationId = worker.conversationId as ConversationId;
  const state = await tx.doc(WorkerRunDoc, conversationId);
  if (handle) {
    const live = await tx.doc(LiveDoc, conversationId);
    if (live.runFailure && !live.run)
      throw new ProjectError("ticket_busy", "This Worker has failed. Start a new Worker instead.");
    delete state.outcome;
    delete state.pendingSpecChange;
    if (live.run) {
      if (state.question) state.question.answered = true;
      const note = state.specVersionRead === specVersion ? undefined : SPEC_CHANGED_NOTE;
      await handle.admit(tx, workerInput(input, note, state.question ? "steer" : mode));
      return;
    }
  }
  if (!state.pendingPrompt) {
    const index = await tx.doc(ProjectIndexDoc);
    index.nextTicketQueueSeq = (index.nextTicketQueueSeq ?? 0) + 1;
    state.queueSeq = index.nextTicketQueueSeq;
    state.pendingPrompt = [];
  }
  state.pendingPrompt.push(input);
}

function preview(content: UserInput) {
  const text =
    typeof content === "string"
      ? content
      : content
          .flatMap((part) => (part.type === "text" && !parseFilePart(part.text) ? [part.text] : []))
          .join(" ") || "Attachment";
  return clipText(text.trim(), STEER_PREVIEW_CHARS);
}

export async function sendTicket(
  harness: Harness,
  launcher: WorkerLauncher,
  ticketId: string,
  target: WorkerTarget,
  content: UserInput,
  context: Context,
  options: TicketSendOptions,
): Promise<SendTicketResponse> {
  const normalized = parseTarget(target);
  if (
    typeof content === "string"
      ? !content.trim()
      : !content.some((part) => part.type === "image" || part.text.trim())
  )
    throw new ProjectError("invalid_message", "Ticket message must not be empty.");
  const id = ticketId.trim();
  const before = await readStoredTicket(harness, id, context);
  if (options.request) {
    const replay = await submittedTicket(harness, id, target, options.request, context);
    if (replay) return replay;
  }
  if (normalized.kind === "start" && isClosedTicket(before))
    throw new ProjectError("ticket_busy", "Reopen the Ticket before starting another Worker.");
  const existing =
    normalized.kind === "send" ? requireWorker(before, normalized.conversationId) : undefined;
  const plan =
    normalized.kind === "start"
      ? await launcher.planStart({ profile: normalized.profile ?? before.profile })
      : undefined;
  const handle =
    existing?.status === "running"
      ? await harness.conversation(existing.conversationId as ConversationId, context)
      : undefined;
  const request = options.request && boundRequest(normalized, options.request);
  return harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, id);
    const submissions = request && (await tx.doc(TicketSubmissionsDoc, id, null));
    if (request && submissions) {
      const replay = lookupReceipt(submissions.receipts, request);
      if (replay) return { ticket: toTicket(ticket), ...replay };
    }
    const now = Date.now();
    function remember(worker: StoredWorker, reportId?: string) {
      const binding = {
        conversationId: worker.conversationId,
        run: worker.n,
        ...(reportId && { reportId }),
      };
      if (request && submissions)
        submissions.receipts = retainReceipts(submissions.receipts, {
          ...request,
          ...binding,
          createdAt: now,
        });
      return binding;
    }
    const recipient =
      normalized.kind === "send" ? requireWorker(ticket, normalized.conversationId) : undefined;
    if (recipient?.status === "review" || recipient?.status === "blocked")
      return { ticket: toTicket(ticket), ...remember(recipient, formatReportId(recipient.n)) };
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
    if (typeof content !== "string" && content.some((part) => part.type === "image"))
      launcher.assertImageSupport(recipient?.model ?? plan?.model);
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
        throw new ProjectError(
          "ticket_not_found",
          `Worker ${normalized.conversationId} is unavailable.`,
        );
      worker = recipient;
      worker.updatedAt = now;
      event = {
        type: "run.steered",
        worker,
        data: { preview: preview(content), by: options.by },
      };
    }
    await deliver(
      tx,
      worker,
      handle,
      ticket.specVersion,
      { from: options.by, content },
      options.mode,
    );
    const binding = remember(worker);
    bumpRevision(ticket, now);
    await appendEvents(tx, [ticketEvent(ticket, event, { revised: true })]);
    if (options.by === "router" && typeof content === "string")
      await tx.appendEntry(RouterDispatchEntry, ROOT_CONVERSATION_ID, {
        data: { callId: options.callId, ticketId: ticket.id, ...binding, text: content, at: now },
      });
    return { ticket: toTicket(ticket), ...binding };
  }, context);
}
