import {
  CompactionTask,
  GenerationTask,
  type Harness,
  type TaskId,
} from "@earendil-works/pi-durable";
import { isLocalOverflow } from "./request-window.ts";

export function logOperation(
  event: string,
  metadata: {
    readonly conversationId?: number;
    readonly taskId?: number;
    readonly port?: number;
    readonly status?: number;
    readonly route?: string;
    readonly reason?: string;
    readonly ticketId?: string;
    readonly workerId?: string;
  } = {},
): void {
  console.error(
    JSON.stringify({ time: new Date().toISOString(), pid: process.pid, event, ...metadata }),
  );
}

export function observeProjectOperations(harness: Harness) {
  const compactions = new Set<TaskId>();
  return harness.observeCommits({
    advance: ({ changes }) => {
      for (const change of changes) {
        if (change.type === "entry") {
          const { conversationId, byTaskId, model } = change.value;
          const failure = model?.find(
            (message) => message.role === "assistant" && message.stopReason === "error",
          );
          if (failure?.role === "assistant") {
            logOperation("llm.error", {
              conversationId,
              ...(byTaskId === undefined ? {} : { taskId: byTaskId }),
              reason: isLocalOverflow(failure) ? "context_window" : "provider_response",
            });
          }
        } else if (change.type === "task") {
          const { kind, id: taskId, conversationId, state, input } = change.value;
          if (kind === CompactionTask.definition.name) {
            if (!compactions.has(taskId) && state.status !== "terminal") {
              compactions.add(taskId);
              const trigger =
                input && typeof input === "object" && "reason" in input ? input.reason : undefined;
              logOperation("compaction.run", {
                conversationId,
                taskId,
                ...(trigger === "manual" || trigger === "threshold" || trigger === "overflow"
                  ? { reason: trigger }
                  : {}),
              });
            }
            if (state.status === "terminal") {
              compactions.delete(taskId);
              const { status } = state.outcome;
              logOperation(status === "completed" ? "compaction.completed" : "compaction.failed", {
                conversationId,
                taskId,
                reason: status,
              });
            }
          } else if (
            kind === GenerationTask.definition.name &&
            state.status === "terminal" &&
            (state.outcome.status === "faulted" || state.outcome.status === "orphaned")
          ) {
            logOperation("llm.error", { conversationId, taskId, reason: state.outcome.status });
          }
        }
      }
    },
    end: () => undefined,
  });
}
