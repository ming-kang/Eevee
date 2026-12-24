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
  EVENT_TEXT_CHARS,
  isClosedTicket,
  isWorking,
  type SendTicketResponse,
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
  TicketDispatchesDoc,
  WorkerBindingDoc,
  WorkerRunDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { withdrawTicketNoticesInTx } from "./notice.ts";
import { nextRevision } from "./revision.ts";
import { reopenTicketInTx } from "./ticket-closure.ts";
import { readStoredTicket, recordTicketRevision, requireTicketInTx } from "./ticket-store.ts";
import { requireWorker, workerConversationId } from "./ticket-workers.ts";
import { toTicket } from "./views.ts";
import { workerInput } from "./worker-input.ts";
import type { WorkerLauncher, WorkerLaunchPlan } from "./worker-launcher.ts";

const REMEMBERED_DISPATCHES = 200;

type NewWorkerTarget = Extract<WorkerTarget, { kind: "start" }>;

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
    round: ticket.round,
    status: "queued",
    title: target.title,
    history: target.history ?? "ticket",
    cwd: plan.cwd,
    activeTasks: 0,
    profile: plan.profileId,
    model: plan.model,
    startedAt: now,
  };
  ticket.workers.push(worker);
  (await tx.doc(WorkerBindingDoc, worker.id, null)).ticketId = ticket.id;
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
    if (state.question) {
      state.resumeTaskId = state.question.taskId;
      delete state.question;
    }
    if (live.run) {
      const note =
        state.specVersionRead === specVersion
          ? undefined
          : specChangedNote(state.specVersionRead, specVersion);
      await handle.admit(tx, workerInput(input, note));
      if (worker.status === "replied") {
        worker.status = "running";
        state.runStartedAt = Date.now();
      }
      if (worker.status !== "waiting") return;
      inputs = [];
    }
  }
  if (state.queue) {
    state.queue.inputs.push(input);
    return;
  }
  const index = await tx.doc(ProjectIndexDoc);
  index.nextTicketQueueSeq = (index.nextTicketQueueSeq ?? 0) + 1;
  worker.status = "queued";
  state.queue = { seq: index.nextTicketQueueSeq, inputs };
}

const ENDED: Partial<Record<StoredWorker["status"], string>> = {
  reported: "already has a saved report",
  failed: "failed",
  stopping: "is stopping",
  stopped: "was stopped",
};

export async function sendTicket(
  harness: Harness,
  launcher: WorkerLauncher,
  id: TicketId,
  target: WorkerTarget,
  content: string,
  taskId: number,
  context: Context,
): Promise<SendTicketResponse> {
  const normalized = parseTarget(target);
  if (typeof content !== "string" || !content.trim())
    throw new ProjectError("invalid_request", "Ticket message must not be empty.");
  const before = await readStoredTicket(harness, id, context);
  const earlier = (await harness.snapshot(TicketDispatchesDoc, id, context))?.recent.find(
    (dispatch) => dispatch.taskId === taskId,
  );
  if (earlier) return { ticket: toTicket(before), workerId: earlier.workerId };
  if (normalized.kind === "start" && isClosedTicket(before))
    throw new ProjectError("ticket_busy", "Reopen the Ticket before starting another Worker.");
  const existing =
    normalized.kind === "send" ? requireWorker(before, normalized.workerId) : undefined;
  const plan =
    normalized.kind === "start"
      ? await launcher.planStart({ profile: normalized.profile ?? before.profile })
      : undefined;
  const handle =
    existing && (isWorking(existing) || existing.status === "replied")
      ? await harness.conversation(workerConversationId(existing.id), context)
      : undefined;
  return harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, id);
    const dispatches = await tx.doc(TicketDispatchesDoc, id, null);
    const replay = dispatches.recent.find((dispatch) => dispatch.taskId === taskId);
    if (replay) return { ticket: toTicket(ticket), workerId: replay.workerId };
    const next = nextRevision(ticket);
    const now = next.updatedAt;
    const recipient =
      normalized.kind === "send" ? requireWorker(ticket, normalized.workerId) : undefined;
    const ended = recipient && ENDED[recipient.status];
    if (ended)
      throw new ProjectError(
        "ticket_busy",
        `Message not sent: ${recipient.id} ${ended}, so its assignment is over. Further work needs a new Worker.`,
      );
    if (isClosedTicket(ticket) || ticket.round !== before.round)
      throw new ProjectError(
        "ticket_busy",
        "Work stopped while this message was being prepared. Confirm the target and send again.",
      );
    const events = ticket.status === "blocked" ? await reopenTicketInTx(tx, ticket) : [];
    let worker: StoredWorker;
    if (normalized.kind === "start") {
      if (!plan || (!normalized.profile && ticket.profile !== before.profile))
        throw new ProjectError("ticket_busy", `Ticket ${id} changed; send again.`);
      worker = await startWorker(tx, ticket, normalized, plan, now);
      events.push({ type: "run.assigned", worker, data: { title: worker.title } });
    } else {
      if (!recipient || !handle)
        throw new ProjectError("ticket_not_found", `Worker ${normalized.workerId} is unavailable.`);
      worker = recipient;
      if (worker.status === "replied") {
        await withdrawTicketNoticesInTx(tx, id, { workerId: worker.id });
        delete worker.reply;
        delete worker.endedAt;
        delete worker.progress;
      }
      events.push({
        type: "run.steered",
        worker,
        data: { preview: clipText(content.trim(), EVENT_TEXT_CHARS) },
      });
    }
    await deliver(tx, worker, handle, ticket.specVersion, content);
    dispatches.recent = [...dispatches.recent, { taskId, workerId: worker.id }].slice(
      -REMEMBERED_DISPATCHES,
    );
    await recordTicketRevision(tx, ticket, events, next);
    await tx.appendEntry(RouterDispatchEntry, ROOT_CONVERSATION_ID, {
      data: {
        ticketId: ticket.id,
        workerId: worker.id,
        text: content,
        at: now,
      },
    });
    return { ticket: toTicket(ticket), workerId: worker.id };
  }, context);
}
