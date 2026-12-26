import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Draft } from "@earendil-works/chord/delta";
import type { CommitObservation, ConversationId, Harness } from "@earendil-works/pi-durable";
import {
  type BackgroundShellTaskRecord,
  backgroundTaskRecordFromTask,
  isOwnedShellTask,
  needsShellHandoffProof,
  ShellTaskCountsDoc,
  type ShellTaskCountsDocValue,
  settleActiveShellTask,
  shellTaskCountsOf,
} from "./docs.ts";

function settleTracked(counts: Draft<ShellTaskCountsDocValue>, task: BackgroundShellTaskRecord) {
  if (!task.state.outcome || !counts.activeTaskIds.includes(task.id)) return;
  // Pi removes the handoff checkpoint at termination, even if there is no Shell result.
  if (needsShellHandoffProof(task, task.conversationId)) counts.faultedHandoffs.push(task.id);
  settleActiveShellTask(counts, task.id, backgroundTaskRecordFromTask(task).status);
}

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
        settleTracked(counts, task);
      }
      result.set(id, shellTaskCountsOf(counts));
    }
  }, context);
  return result;
}

export function observeShellTaskSettlement(
  harness: Pick<Harness, "observeCommits" | "commit">,
  options: {
    readonly context?: Context;
    readonly onError?: (error: unknown) => void;
  } = {},
): CommitObservation {
  const context = options.context ?? BACKGROUND_CONTEXT;
  let ended = false;
  return harness.observeCommits({
    advance: ({ changes }) => {
      const faults: BackgroundShellTaskRecord[] = [];
      for (const change of changes) {
        if (change.type !== "task") continue;
        const task = change.value;
        if (
          isOwnedShellTask(task, task.conversationId, task.id) &&
          task.state.outcome &&
          !task.state.outcome.result
        )
          faults.push(task);
      }
      if (!faults.length) return;
      queueMicrotask(() => {
        if (ended || context.abortSignal?.aborted) return;
        void harness
          .commit(async (tx) => {
            for (const task of faults)
              settleTracked(await tx.doc(ShellTaskCountsDoc, task.conversationId), task);
          }, context)
          .catch((error: unknown) => {
            if (!ended) options.onError?.(error);
          });
      });
    },
    end: () => {
      ended = true;
    },
  });
}
