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
import {
  RouterDispatchEntry,
  type StoredTicket,
  type StoredWorker,
  TicketDispatchesDoc,
  WorkerBindingDoc,
  WorkerRunDoc,
  WorkerWakeQueueDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { readStoredTicket, requireTicketInTx, touchTicket } from "./ticket-store.ts";
import { requireWorker, workerConversationId } from "./ticket-workers.ts";
import { readWorkerActivities, toTicket, workerActivitiesInTx } from "./views.ts";
import { assignmentInputContent, routerMessageInput, steerInputDraft } from "./worker-input.ts";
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
  const existingConversationId =
    normalized.kind === "send" && existing ? workerConversationId(existing.id) : undefined;
  const existingConversation = existingConversationId
    ? await harness.conversation(existingConversationId, context)
    : undefined;
  return harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, id);
    const dispatches = await tx.doc(TicketDispatchesDoc, id, null);
    const replay = dispatches.recent.find((dispatch) => dispatch.taskId === taskId);
    if (replay)
      return {
        ticket: toTicket(ticket, await workerActivitiesInTx(tx, ticket)),
        workerId: replay.workerId,
      };
    const now = Date.now();
    let worker: StoredWorker;
    const queue = await tx.doc(WorkerWakeQueueDoc);
    const requestId = `eevee.worker-input:${taskId}`;
    const hasQueued = queue.items.some((item) => item.requestId === requestId);
    if (normalized.kind === "start") {
      if (isClosedTicket(ticket))
        throw new ProjectError(
          "ticket_busy",
          `Ticket ${id} is closed. Reopen it with ticket open before starting a Worker.`,
        );
      if (!plan)
        throw new ProjectError("ticket_busy", `Worker launch plan for ${id} is unavailable.`);
      worker = await startWorker(tx, ticket, normalized, plan, now);
      const conversationId = workerConversationId(worker.id);
      const initial = assignmentInputContent(ticket, content);
      if (!hasQueued)
        queue.items.push({
          conversationId,
          requestId,
          content: initial.content,
          entry: initial.entry,
          assignmentPrompt: content,
        });
    } else {
      const recipient = requireWorker(ticket, normalized.workerId);
      if (recipient.closedAt !== undefined)
        throw new ProjectError(
          "ticket_busy",
          `Worker ${recipient.id} is closed and cannot receive messages. Start a new Worker instead.`,
        );
      worker = recipient;
      const conversationId = workerConversationId(worker.id);
      const [state, live] = await Promise.all([
        tx.doc(WorkerRunDoc, conversationId),
        tx.doc(LiveDoc, conversationId),
      ]);
      if (state.question) {
        if (!hasQueued)
          queue.items.push({
            conversationId,
            requestId,
            content,
            answer: { taskId: state.question.taskId, text: content },
          });
      } else {
        const message = routerMessageInput(content);
        if (live.run !== undefined && existingConversation) {
          await existingConversation.admit(
            tx,
            steerInputDraft({ content: message.content, entry: message.entry, requestId }),
          );
        } else if (!hasQueued) {
          queue.items.push({
            conversationId,
            requestId,
            content: message.content,
            entry: message.entry,
          });
        }
      }
    }
    touchTicket(ticket, now);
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
