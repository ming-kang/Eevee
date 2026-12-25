import {
  type ConversationHandle,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import type { TaskCompletionNotice, TaskTransitionHook } from "@eevee/agent";
import { FAILED_TASK_STATUSES, TASK_NOTIFICATION_ENTRY_KIND, WorkerId } from "@eevee/protocol";
import { touchTicket, trackTicketTasks, workerInTx } from "./ticket-store.ts";
import { enqueueWorkerWakeInTx, steerInputDraft } from "./worker-input.ts";

export async function deliverTaskCompletionInTx(
  tx: Tx,
  conversation: ConversationHandle,
  delivery: TaskCompletionNotice,
): Promise<void> {
  const { conversationId, content, data, requestId } = delivery;
  const entry = { kind: TASK_NOTIFICATION_ENTRY_KIND, data };
  const isRoot = conversationId === ROOT_CONVERSATION_ID;
  if (!isRoot) {
    const owner = await workerInTx(tx, WorkerId.from(conversationId));
    if (!owner || owner.worker.closedAt !== undefined) return;
  }
  const live = await tx.doc(LiveDoc, conversationId);
  if (isRoot || live.run !== undefined) {
    await conversation.admit(tx, steerInputDraft({ content, requestId, entry }));
    return;
  }
  if (live.runFailure !== undefined) {
    await tx.appendEntry(conversationId, {
      ...entry,
      model: [{ role: "user", content, timestamp: Date.now() }],
    });
    return;
  }
  await enqueueWorkerWakeInTx(tx, { conversationId, requestId, content, entry });
}

export const recordTaskTransition: TaskTransitionHook = async (tx, transition) => {
  const { conversationId, at } = transition;
  if (conversationId === ROOT_CONVERSATION_ID) return;
  const target = await workerInTx(tx, WorkerId.from(conversationId));
  if (!target) return;
  const { ticket, worker } = target;
  if (transition.kind === "started") {
    worker.activeTasks++;
  } else {
    const { status } = transition;
    worker.activeTasks = Math.max(0, worker.activeTasks - 1);
    if (FAILED_TASK_STATUSES.has(status)) ticket.failedTasks++;
  }
  touchTicket(ticket, at);
  await trackTicketTasks(tx, ticket);
};
