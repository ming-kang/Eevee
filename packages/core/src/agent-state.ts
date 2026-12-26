import { CompactionTask, GenerationTask, type LiveState } from "@earendil-works/pi-durable";
import type { AgentSchedule } from "./docs.ts";
import { WORKER_CLEANUP_TASK_NAME } from "./worker-cleanup.ts";

export function runFailureOf(live: Pick<LiveState, "run" | "runFailure"> | undefined) {
  if (live?.run || !live?.runFailure) return undefined;
  const { reason } = live.runFailure;
  return reason === "aborted" || reason === "reset" ? undefined : live.runFailure;
}

export function agentRunFactsOf(live: Pick<LiveState, "run" | "runFailure"> | undefined) {
  return {
    running: live?.run !== undefined,
    failure: runFailureOf(live),
  };
}

export type AgentRunFacts = ReturnType<typeof agentRunFactsOf>;

// Only these timed sleeps are promises to act. Any other sleeping task lets the project close until it is next opened.
export function isRetryTaskSleep(task: {
  readonly kind: string;
  readonly state: { readonly status: string; readonly until?: number };
}): boolean {
  return (
    task.state.status === "sleeping" &&
    task.state.until !== undefined &&
    (task.kind === GenerationTask.definition.name ||
      task.kind === CompactionTask.definition.name ||
      task.kind === WORKER_CLEANUP_TASK_NAME)
  );
}

export function scheduledAgents(schedule: Readonly<AgentSchedule> | undefined) {
  return new Set(schedule?.items.map(({ conversationId }) => conversationId));
}
