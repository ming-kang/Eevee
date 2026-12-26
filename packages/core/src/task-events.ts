import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationHandle,
  type ConversationId,
  type DocumentReader,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { ShellTaskCountsDoc, type TaskCompletionNotice } from "@eevee/agent";
import { TASK_NOTIFICATION_ENTRY_KIND, WorkerId } from "@eevee/protocol";
import type { StoredTicket, WorkerWakeCandidate } from "./docs.ts";
import { workerInTx } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import { DELIBERATE_FAILURE_REASONS } from "./views.ts";
import { enqueueWorkerWakeInTx, steerInputDraft } from "./worker-input.ts";

export type TaskCounts = { activeTasks: number; failedTasks: number };

export async function conversationTaskCountsInTx(
  tx: Tx,
  conversationId: ConversationId,
): Promise<TaskCounts> {
  const counts = await tx.doc(ShellTaskCountsDoc, conversationId);
  return { activeTasks: counts.activeTasks, failedTasks: counts.failedTasks };
}

export async function readTicketTaskCounts(
  reader: DocumentReader,
  ticket: Pick<StoredTicket, "workers">,
  context: Context,
): Promise<TaskCounts> {
  const perWorker = await Promise.all(
    ticket.workers.map(async (worker) =>
      reader.snapshot(ShellTaskCountsDoc, workerConversationId(worker.id), context),
    ),
  );
  return {
    activeTasks: perWorker.reduce((sum, item) => sum + (item?.activeTasks ?? 0), 0),
    failedTasks: perWorker.reduce((sum, item) => sum + (item?.failedTasks ?? 0), 0),
  };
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

export function shouldRetainTaskResult(
  item: WorkerWakeCandidate,
  live: Readonly<LiveState> | undefined,
): boolean {
  return (
    item.entry?.kind === TASK_NOTIFICATION_ENTRY_KIND &&
    live?.run === undefined &&
    live?.runFailure !== undefined &&
    !DELIBERATE_FAILURE_REASONS.has(live.runFailure.reason)
  );
}

export async function retainTaskResultIfFailed(
  tx: Tx,
  item: WorkerWakeCandidate,
  live: Readonly<LiveState>,
): Promise<boolean> {
  if (!item.entry || !shouldRetainTaskResult(item, live)) return false;
  await tx.appendEntry(item.conversationId, {
    ...item.entry,
    model: [{ role: "user", content: item.content, timestamp: Date.now() }],
  });
  return true;
}

export async function deliverTaskCompletionInTx(
  tx: Tx,
  conversation: ConversationHandle,
  delivery: TaskCompletionNotice,
): Promise<void> {
  const { conversationId, content, data, requestId } = delivery;
  const router = conversationId === ROOT_CONVERSATION_ID;
  if (!router) {
    const owner = await workerInTx(tx, WorkerId.from(conversationId));
    if (!owner || owner.worker.closedAt !== undefined) return;
  }
  const item = {
    conversationId,
    content,
    requestId,
    entry: { kind: TASK_NOTIFICATION_ENTRY_KIND, data },
  };
  if (data.cancelReason === "shutdown") return enqueueWorkerWakeInTx(tx, item);

  const live = await tx.doc(LiveDoc, conversationId);
  if (await retainTaskResultIfFailed(tx, item, live)) return;
  if (!router && !live.run) return enqueueWorkerWakeInTx(tx, item);
  await conversation.admit(tx, steerInputDraft(item));
}
