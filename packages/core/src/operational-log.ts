import {
  CompactionTask,
  GenerationTask,
  type Harness,
  type TaskId,
} from "@earendil-works/pi-durable";
import type { EeveeEvent } from "@eevee/protocol";
import { EventsDoc } from "./events.ts";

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
    readonly dispatchNo?: number;
  } = {},
): void {
  console.error(
    JSON.stringify({ time: new Date().toISOString(), pid: process.pid, event, ...metadata }),
  );
}

export function observeProjectOperations(harness: Harness, fromSeq: number) {
  const compactions = new Set<TaskId>();
  let lastSeq = fromSeq;
  return harness.observeCommits({
    advance: ({ changes }) => {
      const fresh: EeveeEvent[] = [];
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
          change.record.kind === EventsDoc.definition.kind
        ) {
          const events = (change.value as { events?: EeveeEvent[] }).events ?? [];
          for (let i = events.length - 1; i >= 0; i--) {
            const event = events[i];
            if (event === undefined || event.seq <= lastSeq) break;
            fresh.push(event);
          }
        }
      }
      fresh.sort((a, b) => a.seq - b.seq);
      for (const event of fresh) {
        if (event.seq <= lastSeq) continue;
        lastSeq = event.seq;
        if (event.ticketId === undefined) continue;
        const binding = {
          ticketId: event.ticketId,
          workerId: event.workerId,
          dispatchNo: event.dispatchNo,
        };
        if (event.type === "run.started") {
          logOperation("ticket.running", binding);
        } else if (event.type === "run.ended") {
          logOperation(`ticket.${event.data.outcome}`, binding);
        }
      }
    },
    end: () => undefined,
  });
}
