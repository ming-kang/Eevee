import type { Context } from "@earendil-works/chord/context";
import type {
  ConversationHandle,
  ConversationId,
  DocumentReader,
  Tx,
} from "@earendil-works/pi-durable";
import { ShellTaskCountsDoc, shellTaskCountsOf, type TaskCompletionNotice } from "@eevee/agent";
import { TASK_NOTIFICATION_ENTRY_KIND } from "@eevee/protocol";
import { submitInput } from "./agent-input.ts";
import type { StoredTicket } from "./docs.ts";
import { workerConversationId } from "./ticket-workers.ts";

export type TaskCounts = ReturnType<typeof shellTaskCountsOf>;

function sumCounts(tasks: TaskCounts[]): TaskCounts {
  return {
    activeTasks: tasks.reduce((sum, item) => sum + item.activeTasks, 0),
    failedTasks: tasks.reduce((sum, item) => sum + item.failedTasks, 0),
  };
}

export async function conversationTaskCountsInTx(
  tx: Tx,
  conversationId: ConversationId,
): Promise<TaskCounts> {
  return shellTaskCountsOf(await tx.doc(ShellTaskCountsDoc, conversationId));
}

export async function readTicketTaskCounts(
  reader: DocumentReader,
  ticket: Pick<StoredTicket, "workers">,
  context: Context,
): Promise<TaskCounts> {
  const perWorker = await Promise.all(
    ticket.workers.map(async (worker) =>
      shellTaskCountsOf(
        await reader.snapshot(ShellTaskCountsDoc, workerConversationId(worker.id), context),
      ),
    ),
  );
  return sumCounts(perWorker);
}

export async function ticketTaskCountsInTx(
  tx: Tx,
  ticket: Pick<StoredTicket, "workers">,
): Promise<TaskCounts> {
  const perWorker = await Promise.all(
    ticket.workers.map((worker) => conversationTaskCountsInTx(tx, workerConversationId(worker.id))),
  );
  return sumCounts(perWorker);
}

export async function deliverTaskCompletionInTx(
  tx: Tx,
  conversation: ConversationHandle,
  delivery: TaskCompletionNotice,
): Promise<void> {
  const { conversationId, content, data, requestId } = delivery;
  await submitInput(
    tx,
    conversation,
    {
      kind: "task",
      conversationId,
      content,
      requestId,
      entry: { kind: TASK_NOTIFICATION_ENTRY_KIND, data },
    },
    data.cancelReason === "shutdown" ? "defer" : "direct",
  );
}
