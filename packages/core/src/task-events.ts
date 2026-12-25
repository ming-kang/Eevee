import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationHandle,
  type ConversationId,
  type DocumentReader,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  isTaskActiveStatus,
  listConversationTasks,
  type TaskCompletionNotice,
  TaskRecordDoc,
  TasksBoardDoc,
} from "@eevee/agent";
import {
  type BackgroundTaskStatus,
  FAILED_TASK_STATUSES,
  TASK_NOTIFICATION_ENTRY_KIND,
  WorkerId,
} from "@eevee/protocol";
import type { StoredTicket } from "./docs.ts";
import { workerInTx } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import { enqueueWorkerWakeInTx, steerInputDraft } from "./worker-input.ts";

export type TaskCounts = { activeTasks: number; failedTasks: number };

function countStatuses(statuses: readonly BackgroundTaskStatus[]): TaskCounts {
  let activeTasks = 0;
  let failedTasks = 0;
  for (const status of statuses) {
    if (isTaskActiveStatus(status)) activeTasks++;
    if (FAILED_TASK_STATUSES.has(status)) failedTasks++;
  }
  return { activeTasks, failedTasks };
}

export async function conversationTaskCountsInTx(
  tx: Tx,
  conversationId: ConversationId,
): Promise<TaskCounts> {
  const { order } = await tx.doc(TasksBoardDoc, conversationId);
  const records = await Promise.all(
    order.map((id) => tx.doc(TaskRecordDoc, conversationId, id, null)),
  );
  return countStatuses(records.map((record) => record.status));
}

export async function readTicketTaskCounts(
  reader: DocumentReader,
  ticket: Pick<StoredTicket, "workers">,
  context: Context,
): Promise<TaskCounts> {
  const perWorker = await Promise.all(
    ticket.workers.map(async (worker) =>
      listConversationTasks(reader, workerConversationId(worker.id), context),
    ),
  );
  return countStatuses(perWorker.flat().map((record) => record.status));
}

export async function ticketTaskCountsInTx(
  tx: Tx,
  ticket: Pick<StoredTicket, "workers">,
): Promise<TaskCounts> {
  const perWorker = await Promise.all(
    ticket.workers.map((worker) => conversationTaskCountsInTx(tx, workerConversationId(worker.id))),
  );
  return {
    activeTasks: perWorker.reduce((sum, item) => sum + item.activeTasks, 0),
    failedTasks: perWorker.reduce((sum, item) => sum + item.failedTasks, 0),
  };
}

export async function deliverTaskCompletionInTx(
  tx: Tx,
  conversation: ConversationHandle,
  delivery: TaskCompletionNotice,
): Promise<void> {
  const { conversationId, content, data, requestId } = delivery;
  const entry = { kind: TASK_NOTIFICATION_ENTRY_KIND, data };
  if (conversationId === ROOT_CONVERSATION_ID) {
    await conversation.admit(tx, steerInputDraft({ content, requestId, entry }));
    return;
  }
  const owner = await workerInTx(tx, WorkerId.from(conversationId));
  if (!owner || owner.worker.closedAt !== undefined) return;
  const live = await tx.doc(LiveDoc, conversationId);
  if (live.runFailure !== undefined) {
    await tx.appendEntry(conversationId, {
      ...entry,
      model: [{ role: "user", content, timestamp: Date.now() }],
    });
    return;
  }
  await enqueueWorkerWakeInTx(tx, { conversationId, requestId, content, entry });
}
