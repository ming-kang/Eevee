import type { Context } from "@earendil-works/chord/context";
import {
  configure,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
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
import { pendingQuestionOf } from "./agent-state.ts";
import {
  AgentScheduleDoc,
  RouterDispatchEntry,
  type StoredTicket,
  type StoredWorker,
  WorkerRunDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { ticketTaskCountsInTx } from "./task-events.ts";
import {
  readStoredTicket,
  requireTicketInTx,
  requireWorkerInTx,
  touchTicket,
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
  };
  ticket.workers.push(worker);
  (await tx.doc(WorkerRunDoc, conversation.id)).ticketId = ticket.id;
  return worker;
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
  const conversation = existing
    ? await harness.conversation(workerConversationId(existing.id), context)
    : undefined;
  const requestId = `eevee.worker-input:${taskId}`;
  return harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, id);
    const response = async (workerId: WorkerId) => ({
      ticket: toTicket(
        ticket,
        await workerActivitiesInTx(tx, ticket),
        await ticketTaskCountsInTx(tx, ticket),
      ),
      workerId,
    });
    const receipt = await tx.submissionByRequest(ROOT_CONVERSATION_ID, requestId);
    if (receipt?.type === "write" && receipt.status === "done") {
      const entry = await tx.entry(receipt.entry);
      if (!RouterDispatchEntry.is(entry) || entry.data.ticketId !== id)
        throw new ProjectError("invalid_request", "Dispatch belongs to a different Ticket.");
      return response(entry.data.workerId);
    }
    const now = Date.now();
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
      (await tx.doc(AgentScheduleDoc)).items.push({
        kind: "assignment",
        conversationId: workerConversationId(worker.id),
        requestId,
        content,
      });
    } else {
      worker = (await requireWorkerInTx(tx, normalized.workerId, id)).worker;
      if (!conversation || worker.closedAt !== undefined)
        throw new ProjectError(
          "ticket_busy",
          `Worker ${worker.id} is closed and cannot receive messages. Start a new Worker instead.`,
        );
      const question = pendingQuestionOf(await tx.doc(LiveDoc, conversation.id));
      await submitInput(tx, conversation, {
        conversationId: conversation.id,
        requestId,
        content,
        ...(question ? { kind: "answer", taskId: question.taskId } : { kind: "message" }),
      });
    }
    touchTicket(ticket, now);
    const dispatch = await tx.appendEntry(RouterDispatchEntry, ROOT_CONVERSATION_ID, {
      data: { ticketId: ticket.id, workerId: worker.id, text: content, at: now },
    });
    await tx.createSubmission({
      type: "write",
      status: "done",
      conversationId: ROOT_CONVERSATION_ID,
      requestId,
      entry: dispatch.id,
    });
    return response(worker.id);
  }, context);
}
