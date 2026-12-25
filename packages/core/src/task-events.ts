import {
  type ConversationHandle,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import type { TaskCompletionNotice, TaskTransitionHook } from "@eevee/agent";
import { FAILED_TASK_STATUSES, TASK_NOTIFICATION_ENTRY_KIND, WorkerId } from "@eevee/protocol";
import { touchTicket, trackTicketTasks, workerInTx } from "./ticket-store.ts";
import { enqueueAgentInputInTx } from "./worker-input.ts";

export async function deliverTaskCompletionInTx(
  tx: Tx,
  _conversation: ConversationHandle,
  delivery: TaskCompletionNotice,
): Promise<void> {
  const { conversationId, content, data, requestId } = delivery;
  if (conversationId !== ROOT_CONVERSATION_ID) {
    const owner = await workerInTx(tx, WorkerId.from(conversationId));
    if (!owner || owner.worker.closedAt !== undefined) return;
  }
  const live = await tx.doc(LiveDoc, conversationId);
  if (live.run === undefined && live.runFailure !== undefined) {
    await tx.appendEntry(conversationId, {
      kind: TASK_NOTIFICATION_ENTRY_KIND,
      data,
      model: [{ role: "user", content, timestamp: Date.now() }],
    });
    return;
  }
  await enqueueAgentInputInTx(tx, {
    kind: "input",
    conversationId,
    requestId,
    content,
    entry: { kind: TASK_NOTIFICATION_ENTRY_KIND, data },
  });
}

export const recordTaskTransition: TaskTransitionHook = async (tx, transition) => {
  const { conversationId, at } = transition;
  if (conversationId === ROOT_CONVERSATION_ID) return;
  const target = await workerInTx(tx, WorkerId.from(conversationId));
  if (!target) return;
  const { ticket, worker } = target;
  const previous = ticket.activeTasks;
  if (transition.kind === "started") {
    ticket.activeTasks++;
    worker.activeTasks++;
  } else {
    const { status } = transition;
    ticket.activeTasks = Math.max(0, ticket.activeTasks - 1);
    worker.activeTasks = Math.max(0, worker.activeTasks - 1);
    if (FAILED_TASK_STATUSES.has(status)) ticket.failedTasks++;
  }
  touchTicket(ticket, at);
  await trackTicketTasks(tx, ticket, previous);
};
