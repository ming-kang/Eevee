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
  type SendTicketResponse,
  SPEC_CHANGED_NOTE,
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
import { formatTicketBrief } from "./ticket-ops.ts";
import { readStoredTicket, recordTicketRevision, requireTicketInTx } from "./ticket-store.ts";
import { requireWorker, workerConversationId } from "./ticket-workers.ts";
import { readWorkerActivities, toTicket, workerActivitiesInTx } from "./views.ts";
import { workerInput } from "./worker-input.ts";
import type { WorkerLauncher, WorkerLaunchPlan } from "./worker-launcher.ts";

const REMEMBERED_DISPATCHES = 200;

type NewWorkerTarget = Extract<WorkerTarget, { kind: "start" }>;

function parseTarget(target: WorkerTarget): WorkerTarget {
  const normalized =
    target?.kind === "start" && typeof target.title === "string"
      ? { ...target, title: target.title.trim() }
      : target;
  if (!validateWithSchema(WorkerTargetSchema, normalized).ok)
    throw new ProjectError(
      "invalid_request",
      "Start a Worker with a one-line title and optional profile, or send to a workerId.",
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
    title: target.title,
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

async function enqueueTicketInput(
  tx: Tx,
  state: { queue?: { seq: number; inputs: string[]; noticed?: true } },
  input: string,
) {
  if (state.queue) {
    state.queue.inputs.push(input);
    return;
  }
  const index = await tx.doc(ProjectIndexDoc);
  index.nextTicketQueueSeq = (index.nextTicketQueueSeq ?? 0) + 1;
  state.queue = { seq: index.nextTicketQueueSeq, inputs: [input] };
}

async function deliver(
  tx: Tx,
  ticket: StoredTicket,
  worker: StoredWorker,
  handle: ConversationHandle,
  input: string,
) {
  const conversationId = workerConversationId(worker.id);
  const state = await tx.doc(WorkerRunDoc, conversationId);
  const live = await tx.doc(LiveDoc, conversationId);
  const context = state.pendingTicketChange
    ? `${SPEC_CHANGED_NOTE}\n\n${formatTicketBrief(ticket)}`
    : undefined;

  if (state.question && live.run) {
    const taskId = state.question.taskId;
    await handle.admit(tx, workerInput(input, context));
    delete state.question;
    delete state.pendingTicketChange;
    state.resumeTaskId = taskId;
    return;
  }
  if (live.run && state.runStartedAt !== undefined) {
    await handle.admit(tx, workerInput(input, context));
    delete state.pendingTicketChange;
    return;
  }
  delete state.question;
  await enqueueTicketInput(tx, state, input);
}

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
  if (earlier)
    return {
      ticket: toTicket(before, await readWorkerActivities(harness, before, context)),
      workerId: earlier.workerId,
    };
  if (normalized.kind === "start" && isClosedTicket(before))
    throw new ProjectError(
      "ticket_busy",
      `Ticket ${id} is closed. Reopen it with ticket open before starting a Worker.`,
    );
  const existing =
    normalized.kind === "send" ? requireWorker(before, normalized.workerId) : undefined;
  if (existing?.closedAt !== undefined)
    throw new ProjectError(
      "ticket_busy",
      `Worker ${existing.id} is closed and cannot receive messages. Start a new Worker instead.`,
    );
  const plan =
    normalized.kind === "start"
      ? await launcher.planStart({ profile: normalized.profile ?? before.profile })
      : undefined;
  const handle = existing
    ? await harness.conversation(workerConversationId(existing.id), context)
    : undefined;
  if (existing)
    await harness.commit(
      (tx) => withdrawTicketNoticesInTx(tx, id, { workerId: existing.id }),
      context,
    );
  return harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, id);
    const dispatches = await tx.doc(TicketDispatchesDoc, id, null);
    const replay = dispatches.recent.find((dispatch) => dispatch.taskId === taskId);
    if (replay)
      return {
        ticket: toTicket(ticket, await workerActivitiesInTx(tx, ticket)),
        workerId: replay.workerId,
      };
    const next = nextRevision(ticket);
    const now = next.updatedAt;
    const events: Parameters<typeof recordTicketRevision>[2][number][] = [];
    let worker: StoredWorker;
    if (normalized.kind === "start") {
      if (isClosedTicket(ticket))
        throw new ProjectError(
          "ticket_busy",
          `Ticket ${id} is closed. Reopen it with ticket open before starting a Worker.`,
        );
      if (!plan)
        throw new ProjectError("ticket_busy", `Worker launch plan for ${id} is unavailable.`);
      worker = await startWorker(tx, ticket, normalized, plan, now);
      events.push({ type: "run.assigned", worker, data: { title: worker.title } });
      const state = await tx.doc(WorkerRunDoc, workerConversationId(worker.id));
      await enqueueTicketInput(tx, state, content);
    } else {
      const recipient = requireWorker(ticket, normalized.workerId);
      if (recipient.closedAt !== undefined)
        throw new ProjectError(
          "ticket_busy",
          `Worker ${recipient.id} is closed and cannot receive messages. Start a new Worker instead.`,
        );
      if (!handle)
        throw new ProjectError("ticket_not_found", `Worker ${normalized.workerId} is unavailable.`);
      worker = recipient;
      await deliver(tx, ticket, worker, handle, content);
      events.push({
        type: "run.steered",
        worker,
        data: { preview: clipText(content.trim(), EVENT_TEXT_CHARS) },
      });
    }
    await recordTicketRevision(tx, ticket, events, next);
    const activities = await workerActivitiesInTx(tx, ticket);
    await tx.appendEntry(RouterDispatchEntry, ROOT_CONVERSATION_ID, {
      data: {
        ticketId: ticket.id,
        workerId: worker.id,
        text: content,
        at: now,
      },
    });
    dispatches.recent = [...dispatches.recent, { taskId, workerId: worker.id }].slice(
      -REMEMBERED_DISPATCHES,
    );
    return { ticket: toTicket(ticket, activities), workerId: worker.id };
  }, context);
}
