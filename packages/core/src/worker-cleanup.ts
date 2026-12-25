import { type ConversationId, defineTask } from "@earendil-works/pi-durable";
import { pendingTasksInTx } from "@eevee/agent";
import { WorkerRunDoc } from "./docs.ts";

export type WorkerCleanupCheckpoint =
  | { readonly phase: "abort-run" }
  | { readonly phase: "stop-tasks" };

const RETRY_DELAY_MS = 1_000;

export function createWorkerCleanupTask(deps: {
  readonly stopTasks: (conversationId: ConversationId) => Promise<unknown>;
}) {
  return defineTask<Record<string, never>, WorkerCleanupCheckpoint, null>({
    name: "eevee.worker-cleanup",
    version: 1,
    initial: () => ({ phase: "abort-run" }),
    phases: {
      "abort-run": async (_task, runtime, context) => {
        try {
          const handle = await runtime.conversation(runtime.conversationId, context);
          if (handle) await handle.abort(context);
          await runtime.commit(async (tx) => {
            const state = await tx.doc(WorkerRunDoc, runtime.conversationId);
            delete state.question;
            return {
              status: "running" as const,
              checkpoint: { phase: "stop-tasks" as const },
            };
          }, context);
        } catch (error) {
          runtime.report(error);
          await runtime.commit(
            () => ({
              status: "sleeping" as const,
              until: runtime.now() + RETRY_DELAY_MS,
              checkpoint: { phase: "abort-run" as const },
            }),
            context,
          );
        }
      },
      "stop-tasks": async (_task, runtime, context) => {
        try {
          await deps.stopTasks(runtime.conversationId);
        } catch (error) {
          runtime.report(error);
          await runtime.commit(
            () => ({
              status: "sleeping" as const,
              until: runtime.now() + RETRY_DELAY_MS,
              checkpoint: { phase: "stop-tasks" as const },
            }),
            context,
          );
          return;
        }
        await runtime.commit(async (tx) => {
          const active = await pendingTasksInTx(tx, runtime.conversationId);
          if (active.length > 0) {
            return {
              status: "sleeping" as const,
              until: runtime.now() + RETRY_DELAY_MS,
              checkpoint: { phase: "stop-tasks" as const },
            };
          }
          const state = await tx.doc(WorkerRunDoc, runtime.conversationId);
          delete state.stopping;
          return {
            status: "terminal" as const,
            outcome: { status: "completed" as const, result: null },
          };
        }, context);
      },
    },
    abort: async (_task, runtime, context) => {
      try {
        await deps.stopTasks(runtime.conversationId);
      } catch (error) {
        runtime.report(error);
      }
      await runtime.commit(async (tx) => {
        delete (await tx.doc(WorkerRunDoc, runtime.conversationId)).stopping;
        return { status: "terminal" as const, outcome: { status: "aborted" as const } };
      }, context);
    },
  });
}

export type WorkerCleanupTask = ReturnType<typeof createWorkerCleanupTask>;
