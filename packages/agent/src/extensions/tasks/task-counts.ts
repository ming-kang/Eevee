import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import {
  backgroundTaskRecordFromTask,
  isOwnedShellTask,
  ShellTaskCountsDoc,
  settleActiveShellTask,
  shellTaskCountsOf,
} from "./docs.ts";

// Shell tasks settle their own count. Only a Pi fault skips that, and is settled when the project next opens.
export async function reconcileShellTaskCounts(
  source: Pick<Harness, "commit">,
  conversationIds: readonly ConversationId[],
  context: Context = BACKGROUND_CONTEXT,
) {
  const result = new Map<ConversationId, ReturnType<typeof shellTaskCountsOf>>();
  if (conversationIds.length === 0) return result;
  await source.commit(async (tx) => {
    for (const id of conversationIds) {
      const counts = await tx.doc(ShellTaskCountsDoc, id);
      for (const taskId of [...counts.activeTaskIds]) {
        const task = await tx.task(taskId);
        if (!isOwnedShellTask(task, id, taskId))
          throw new Error(`Missing Shell task ${taskId} on conversation ${id}`);
        if (task.state.outcome)
          settleActiveShellTask(counts, taskId, backgroundTaskRecordFromTask(task).status);
      }
      result.set(id, shellTaskCountsOf(counts));
    }
  }, context);
  return result;
}
