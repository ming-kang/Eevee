import {
  type ConversationHandle,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import type { TaskCompletionNotice, TaskTransitionHook } from "@eevee/agent";
import {
  clipText,
  EVENT_TEXT_CHARS,
  FAILED_TASK_STATUSES,
  TASK_NOTIFICATION_ENTRY_KIND,
  WorkerId,
} from "@eevee/protocol";
import { WorkerRunDoc } from "./docs.ts";
import { appendEvents, type EventDraft } from "./events.ts";
import { recordTicketRevision, trackTicketTasks, workerInTx } from "./ticket-store.ts";
import { enqueueWorkerInput } from "./worker-input.ts";

export async function deliverTaskCompletionInTx(
  tx: Tx,
  conversation: ConversationHandle,
  delivery: TaskCompletionNotice,
): Promise<void> {
  const { conversationId, content, data, requestId } = delivery;
  const live = await tx.doc(LiveDoc, conversationId);
  const userCancelled = data.status === "cancelled" && data.cancelReason === "user";
  if (userCancelled) {
    if (live.run !== undefined) {
      await conversation.admit(tx, {
        type: "input",
        content,
        whenBusy: "steer",
        onAbort: "keep",
        requestId,
        entry: { kind: TASK_NOTIFICATION_ENTRY_KIND, data },
      });
    } else {
      await conversation.admit(tx, {
        type: "write",
        requestId,
        entry: {
          kind: TASK_NOTIFICATION_ENTRY_KIND,
          data,
          model: [{ role: "user", content, timestamp: Date.now() }],
        },
      });
    }
    return;
  }
  if (conversationId === ROOT_CONVERSATION_ID) {
    await conversation.admit(tx, {
      type: "input",
      content,
      whenBusy: "followUp",
      onAbort: "keep",
      requestId,
      entry: { kind: TASK_NOTIFICATION_ENTRY_KIND, data },
    });
    return;
  }
  const owner = await workerInTx(tx, WorkerId.from(conversationId));
  if (!owner || owner.worker.closedAt !== undefined) return;
  if (live.run !== undefined) {
    await conversation.admit(tx, {
      type: "input",
      content,
      whenBusy: "followUp",
      onAbort: "keep",
      requestId,
      entry: { kind: TASK_NOTIFICATION_ENTRY_KIND, data },
    });
    return;
  }
  if (live.runFailure !== undefined) {
    await conversation.admit(tx, {
      type: "write",
      requestId,
      entry: {
        kind: TASK_NOTIFICATION_ENTRY_KIND,
        data,
        model: [{ role: "user", content, timestamp: Date.now() }],
      },
    });
    return;
  }
  const state = await tx.doc(WorkerRunDoc, conversationId);
  await enqueueWorkerInput(tx, state, { text: content, notice: data });
  await recordTicketRevision(tx, owner.ticket, []);
}

export const recordTaskTransition: TaskTransitionHook = async (tx, transition) => {
  const { conversationId, taskId, at } = transition;
  if (conversationId === ROOT_CONVERSATION_ID) return;
  const target = await workerInTx(tx, WorkerId.from(conversationId));
  if (!target) return;
  const { ticket, worker } = target;
  const previous = ticket.activeTasks;
  let event: EventDraft;
  if (transition.kind === "started") {
    ticket.activeTasks++;
    worker.activeTasks++;
    const command = clipText(transition.command, EVENT_TEXT_CHARS);
    event = { type: "task.started", worker, data: { taskId, command } };
  } else {
    const { status, exitCode } = transition;
    ticket.activeTasks = Math.max(0, ticket.activeTasks - 1);
    worker.activeTasks = Math.max(0, worker.activeTasks - 1);
    if (FAILED_TASK_STATUSES.has(status)) ticket.failedTasks++;
    event = {
      type: "task.ended",
      worker,
      data: { taskId, status, ...(exitCode !== undefined && { exitCode }) },
    };
  }
  await trackTicketTasks(tx, ticket, previous);
  await appendEvents(tx, ticket.id, [event], at);
};
