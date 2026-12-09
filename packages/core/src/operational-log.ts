import {
  CompactionTask,
  type ConversationId,
  GenerationTask,
  type Harness,
  type TaskId,
} from "@earendil-works/pi-durable";
import { WorkerDoc } from "./docs.ts";

export function logOperation(
  event: string,
  metadata: {
    readonly conversationId?: number;
    readonly taskId?: number;
    readonly port?: number;
    readonly status?: number;
    readonly route?: string;
    readonly reason?: string;
  } = {},
): void {
  console.error(
    JSON.stringify({ time: new Date().toISOString(), pid: process.pid, event, ...metadata }),
  );
}

export function observeProjectOperations(harness: Harness) {
  const compactions = new Set<TaskId>();
  const workerStates = new Map<ConversationId, string>();
  return harness.observeCommits({
    advance: ({ changes, seq }) => {
      for (const change of changes) {
        if (change.type === "entry") {
          const { conversationId, byTaskId, model } = change.value;
          if (
            model?.some((message) => message.role === "assistant" && message.stopReason === "error")
          ) {
            logOperation("llm.error", {
              conversationId,
              ...(byTaskId === undefined ? {} : { taskId: byTaskId }),
              reason: "provider_response",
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
        } else if (
          change.type === "document" &&
          change.kind === "change" &&
          change.record.kind === WorkerDoc.definition.kind
        ) {
          const worker = change.value.worker;
          if (
            worker === null ||
            typeof worker !== "object" ||
            !("conversationId" in worker) ||
            typeof worker.conversationId !== "number" ||
            !("status" in worker) ||
            typeof worker.status !== "string"
          )
            continue;
          const conversationId = worker.conversationId as ConversationId;
          const { status } = worker;
          const previous = workerStates.get(conversationId);
          if (previous === status) continue;
          workerStates.set(conversationId, status);
          if (status === "running" && change.record.createdAt === seq) {
            logOperation("worker.dispatch", { conversationId });
          } else if (status === "finished" || status === "failed" || status === "stopped") {
            logOperation(status === "finished" ? "worker.completed" : `worker.${status}`, {
              conversationId,
            });
          }
        }
      }
    },
    end: () => undefined,
  });
}
