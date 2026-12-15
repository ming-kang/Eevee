import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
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
  parseFilePart,
  type SendTicketResponse,
  STEER_PREVIEW_CHARS,
  validateWithSchema,
  WORKER_TITLE_MAX_CHARS,
  type WorkerTarget,
  WorkerTitleSchema,
} from "@eevee/protocol";
import {
  ProjectIndexDoc,
  RouterDispatchEntry,
  type StoredTicket,
  type StoredWorker,
  type TicketReceipt,
  TicketSubmissionsDoc,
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
import { setProgress } from "./ticket-edits.ts";
import {
  readStoredTicket,
  readTicket,
  requireTicketInTx,
  toTicket,
  withdrawTicketMessagesInTx,
} from "./ticket-ops.ts";
import { latestDispatch, requireWorker } from "./ticket-workers.ts";
import { queueWorkerInput, SPEC_CHANGED_NOTE, workerInput } from "./worker-input.ts";
import type { WorkerLauncher, WorkerLaunchPlan } from "./worker-launcher.ts";

export type TicketSendOptions = MessageSendOptions &
  ({ readonly by: "user" } | { readonly by: "router"; readonly callId: string });

type NewWorkerTarget = Extract<WorkerTarget, { kind: "new" }> & { history: "own" | "ticket" };
type DispatchTarget = NewWorkerTarget | Extract<WorkerTarget, { kind: "continue" }>;

function parseTarget(target: WorkerTarget): DispatchTarget {
  if (target?.kind === "continue") return target;
  if (target?.kind !== "new")
    throw new ProjectError("invalid_message", "Choose a new or existing Worker.");
  const title = typeof target.title === "string" ? target.title.trim() : "";
  if (!validateWithSchema(WorkerTitleSchema, title).ok)
    throw new ProjectError(
      "invalid_message",
      `A new Worker needs a one-line title of up to ${WORKER_TITLE_MAX_CHARS} characters.`,
    );
  const assignment = typeof target.assignment === "string" ? target.assignment.trim() : "";
  if (!assignment) throw new ProjectError("invalid_message", "A new Worker needs an assignment.");
  const history = target.history === undefined ? "ticket" : target.history;
  if (history !== "own" && history !== "ticket")
    throw new ProjectError("invalid_message", 'Worker history must be "own" or "ticket".');
  return { ...target, title, assignment, history };
}

function boundRequest(target: DispatchTarget, request: SubmissionRequest): SubmissionRequest {
  const identity =
    target.kind === "new"
      ? [target.kind, target.title, target.assignment, target.profile, target.history]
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
  return { conversationId: receipt.conversationId, run: receipt.run };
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

function checkTarget(ticket: StoredTicket, target: DispatchTarget) {
  const worker =
    target.kind === "continue" ? requireWorker(ticket, target.conversationId) : undefined;
  if (ticket.status === "stopping" || worker?.status === "stopping")
    throw new ProjectError(
      "ticket_busy",
      "Wait for the stop to finish before dispatching more work.",
    );
  return worker;
}

async function startWorker(
  tx: Tx,
  ticket: StoredTicket,
  target: NewWorkerTarget,
  plan: WorkerLaunchPlan,
  n: number,
  now: number,
): Promise<StoredWorker> {
  const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
  await configure(tx, conversation.id, plan.agent);
  const worker: StoredWorker = {
    n,
    status: "running",
    title: target.title,
    assignment: target.assignment,
    history: target.history,
    conversationId: conversation.id,
    cwd: plan.cwd,
    ...(plan.profileId && { profile: plan.profileId }),
    ...(plan.model && { model: plan.model }),
    startedAt: now,
    updatedAt: now,
  };
  ticket.workers.push(worker);
  return worker;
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
  const existing = checkTarget(before, normalized);
  const plan =
    normalized.kind === "new"
      ? await launcher.planStart({ profile: normalized.profile ?? before.profile })
      : undefined;
  if (typeof content !== "string" && content.some((part) => part.type === "image"))
    launcher.assertImageSupport(existing?.model ?? plan?.model);
  const handle =
    existing && (await harness.conversation(existing.conversationId as ConversationId, context));
  if (existing && !handle)
    throw new ProjectError("ticket_not_found", `Worker ${existing.conversationId} is unavailable.`);
  const request = options.request && boundRequest(normalized, options.request);
  return harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, id);
    const submissions = request && (await tx.doc(TicketSubmissionsDoc, id, null));
    if (request && submissions) {
      const replay = lookupReceipt(submissions.receipts, request);
      if (replay) return { ticket: toTicket(ticket), ...replay };
    }
    const now = Date.now();
    let worker = checkTarget(ticket, normalized);
    if (
      (ticket.lastCloseRevision ?? 0) > before.revision ||
      (existing?.status === "running" && (worker?.n !== existing.n || worker.status === "stopped"))
    )
      throw new ProjectError(
        "ticket_busy",
        "Work stopped while this message was being prepared. Confirm the target and send again.",
      );
    const running = worker?.status === "running";
    const replacedRun = running ? undefined : worker?.n;
    const next = (latestDispatch(ticket)?.n ?? 0) + 1;
    if (!worker) {
      if (
        !plan ||
        normalized.kind !== "new" ||
        (!normalized.profile && ticket.profile !== before.profile)
      )
        throw new ProjectError("ticket_busy", `Ticket ${id} changed; send again.`);
      worker = await startWorker(tx, ticket, normalized, plan, next, now);
    }
    const conversationId = worker.conversationId as ConversationId;
    const state = await tx.doc(WorkerRunDoc, conversationId);
    const events: TicketEventDraft[] = [];
    worker.updatedAt = now;
    delete state.outcome;
    delete state.pendingSpecChange;
    if (!running) {
      state.minEntryId = existing ? ((await tx.latestEntryId(conversationId)) ?? 0) + 1 : 1;
      worker.n = next;
      worker.startedAt = now;
      delete worker.failure;
      worker.status = "running";
      delete worker.reportSpecVersion;
      events.push({
        type: "ticket.status",
        worker,
        data: { from: ticket.status, to: "running", workerTitle: worker.title },
      });
      events.push(...setProgress(worker, ""));
      ticket.status = "running";
      delete ticket.wholeStopRequested;
      delete ticket.report;
      delete ticket.acceptance;
    } else {
      events.push({
        type: "run.steered",
        worker,
        data: { preview: preview(content), by: options.by },
      });
    }
    const input = { from: options.by, content };
    if (running && handle && (await tx.doc(LiveDoc, conversationId)).run !== undefined) {
      await handle.admit(
        tx,
        workerInput(
          input,
          state.specVersionRead === ticket.specVersion ? undefined : SPEC_CHANGED_NOTE,
          options.mode,
        ),
      );
    } else {
      if (!state.pendingPrompt) {
        const index = await tx.doc(ProjectIndexDoc);
        index.nextTicketQueueSeq = (index.nextTicketQueueSeq ?? 0) + 1;
        state.queueSeq = index.nextTicketQueueSeq;
        delete state.queuedNoticed;
      }
      queueWorkerInput(state, input);
    }
    const binding = { conversationId, run: worker.n };
    if (request && submissions)
      submissions.receipts = retainReceipts(submissions.receipts, {
        ...request,
        ...binding,
        createdAt: now,
      });
    if (replacedRun !== undefined)
      await withdrawTicketMessagesInTx(tx, ticket.id, now, { conversationId, run: replacedRun });
    bumpRevision(ticket, now);
    await appendEvents(
      tx,
      events.map((draft) => ticketEvent(ticket, draft, { revised: true })),
    );
    if (options.by === "router" && typeof content === "string")
      await tx.appendEntry(RouterDispatchEntry, ROOT_CONVERSATION_ID, {
        data: { callId: options.callId, ticketId: ticket.id, ...binding, text: content, at: now },
      });
    return { ticket: toTicket(ticket), ...binding };
  }, context);
}
