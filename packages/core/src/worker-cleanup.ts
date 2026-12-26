import {
  type ConversationId,
  defineTask,
  InboxDoc,
  type SubmissionId,
} from "@earendil-works/pi-durable";
import { WorkerRunDoc } from "./docs.ts";

const COMPLETED = {
  status: "terminal",
  outcome: { status: "completed", result: null },
} as const;

const RETRY_DELAY_MS = 1_000;
export const WORKER_CLEANUP_TASK_NAME = "eevee.worker-cleanup";

export function createWorkerCleanupTask(deps: {
  readonly abortSubmission: (conversationId: ConversationId, id: SubmissionId) => Promise<unknown>;
}) {
  return defineTask<{ workerConversationId: ConversationId }, { phase: "cleanup" }, null>({
    name: WORKER_CLEANUP_TASK_NAME,
    version: 1,
    initial: () => ({ phase: "cleanup" }),
    phases: {
      cleanup: async (task, runtime, context) => {
        const conversationId = task.input.workerConversationId;
        try {
          const handle = await runtime.conversation(conversationId, context);
          if (handle) await handle.abort(context, { background: true });
          const inbox = await runtime.snapshot(InboxDoc, conversationId, context);
          for (const item of inbox?.items ?? []) {
            if (item.mode !== "write") await deps.abortSubmission(conversationId, item.id);
          }
          await runtime.commit(async (tx) => {
            delete (await tx.doc(WorkerRunDoc, conversationId)).stopping;
            return COMPLETED;
          }, context);
        } catch (error) {
          runtime.report(error);
          await runtime.commit(
            () => ({
              status: "sleeping" as const,
              until: runtime.now() + RETRY_DELAY_MS,
              checkpoint: { phase: "cleanup" as const },
            }),
            context,
          );
        }
      },
    },
    abort: async (task, runtime, context) => {
      await runtime.commit(async (tx) => {
        delete (await tx.doc(WorkerRunDoc, task.input.workerConversationId)).stopping;
        return { status: "terminal" as const, outcome: { status: "aborted" as const } };
      }, context);
    },
  });
}

export type WorkerCleanupTask = ReturnType<typeof createWorkerCleanupTask>;
