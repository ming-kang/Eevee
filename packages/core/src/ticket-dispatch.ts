import type { Context } from "@earendil-works/chord/context";
import {
  configure,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type TaskId,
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
  WorkerRunDoc,
  WorkerWakeQueueDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { ticketTaskCountsInTx } from "./task-events.ts";
import { readStoredTicket, requireTicketInTx, touchTicket } from "./ticket-store.ts";
import { requireWorker, workerConversationId } from "./ticket-workers.ts";
import { pendingQuestionOf, toTicket, workerActivitiesInTx } from "./views.ts";
import { assignmentInputContent, routerMessageInput, steerInputDraft } from "./worker-input.ts";
import type { WorkerLauncher, WorkerLaunchPlan } from "./worker-launcher.ts";
import {
  WORKER_REPORT_SIGNAL_KEY,
  WorkerReportTask,
  workerReportTaskInput,
} from "./worker-report.ts";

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
    ownership: { kind: "task", taskId: ticket.anchorTaskId },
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
  const existingConversationId =
    normalized.kind === "send" && existing ? workerConversationId(existing.id) : undefined;
  const existingConversation = existingConversationId
    ? await harness.conversation(existingConversationId, context)
    : undefined;
  const requestId = `eevee.worker-input:${taskId}`;
  let steerReporterId: TaskId | undefined;
  if (
    normalized.kind === "send" &&
    existing &&
    existing.closedAt === undefined &&
    existingConversationId !== undefined
  ) {
    const liveBefore = await harness.snapshot(LiveDoc, existingConversationId, context);
    if (liveBefore?.run !== undefined && pendingQuestionOf(liveBefore) === undefined) {
      steerReporterId = await harness.commit(
        (tx) =>
          tx.createTask(
            WorkerReportTask,
            workerReportTaskInput(existingConversationId, requestId),
            {
              ownership: { kind: "conversation" },
              conversationId: ROOT_CONVERSATION_ID,
              background: true,
            },
          ),
        context,
      );
    }
  }
  const outcome = await harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, id);
    const queue = await tx.doc(WorkerWakeQueueDoc);
    const queued = queue.items.find((item) => item.requestId === requestId);
    if (queued) {
      return {
        kind: "settled" as const,
        response: {
          ticket: toTicket(
            ticket,
            await workerActivitiesInTx(tx, ticket),
            await ticketTaskCountsInTx(tx, ticket),
          ),
          workerId: WorkerId.from(queued.conversationId),
        },
      };
    }
    for (const candidate of ticket.workers) {
      const earlier = await tx.submissionByRequest(workerConversationId(candidate.id), requestId);
      if (earlier) {
        return {
          kind: "settled" as const,
          response: {
            ticket: toTicket(
              ticket,
              await workerActivitiesInTx(tx, ticket),
              await ticketTaskCountsInTx(tx, ticket),
            ),
            workerId: candidate.id,
          },
        };
      }
    }
    const now = Date.now();
    let worker: StoredWorker;
    let admittedSteer = false;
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
      const live = await tx.doc(LiveDoc, conversationId);
      const question = pendingQuestionOf(live);
      if (question) {
        queue.items.push({
          conversationId,
          requestId,
          content,
          answer: { taskId: question.taskId, text: content },
        });
      } else {
        const message = routerMessageInput(content);
        if (live.run !== undefined && existingConversation && steerReporterId !== undefined) {
          await existingConversation.admit(tx, {
            ...steerInputDraft({ content: message.content, entry: message.entry, requestId }),
            notify: { taskId: steerReporterId, key: WORKER_REPORT_SIGNAL_KEY },
          });
          admittedSteer = true;
        } else {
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
    const [activities, taskCounts] = await Promise.all([
      workerActivitiesInTx(tx, ticket),
      ticketTaskCountsInTx(tx, ticket),
    ]);
    await tx.appendEntry(RouterDispatchEntry, ROOT_CONVERSATION_ID, {
      data: {
        ticketId: ticket.id,
        workerId: worker.id,
        text: content,
        at: now,
      },
    });
    return {
      kind: "sent" as const,
      admittedSteer,
      response: { ticket: toTicket(ticket, activities, taskCounts), workerId: worker.id },
    };
  }, context);
  if (steerReporterId !== undefined && !(outcome.kind === "sent" && outcome.admittedSteer)) {
    await harness.abortTask(steerReporterId, context).catch(() => undefined);
  }
  return outcome.response;
}
