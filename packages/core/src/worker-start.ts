import { type ConversationHandle, configure, LiveDoc, type Tx } from "@earendil-works/pi-durable";
import {
  specChangedNote,
  validateWithSchema,
  WorkerId,
  type WorkerTarget,
  WorkerTargetSchema,
} from "@eevee/protocol";
import {
  ProjectIndexDoc,
  type StoredTicket,
  type StoredWorker,
  WorkerBindingDoc,
  WorkerRunDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { setTicketStatus } from "./ticket-store.ts";
import { latestDispatch, workerConversationId } from "./ticket-workers.ts";
import { workerInput } from "./worker-input.ts";
import type { WorkerLaunchPlan } from "./worker-launcher.ts";

export type NewWorkerTarget = Extract<WorkerTarget, { kind: "start" }>;

export function normalizeStartTarget(target: NewWorkerTarget): NewWorkerTarget {
  const normalized = {
    ...target,
    title: target.title.trim(),
    history: target.history ?? "ticket",
  };
  if (!validateWithSchema(WorkerTargetSchema, normalized).ok)
    throw new ProjectError(
      "invalid_request",
      "Start a Worker with a one-line title and optional profile and history.",
    );
  return normalized;
}

export async function startWorker(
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

export async function deliverWorkerInput(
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
