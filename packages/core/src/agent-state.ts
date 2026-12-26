import type { InboxState, LiveState } from "@earendil-works/pi-durable";
import type { AgentSchedule } from "./docs.ts";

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

export function inboxHasPendingInput(inbox: InboxState | undefined): boolean {
  return inbox?.items.some((item) => item.mode !== "write") ?? false;
}

export function scheduledAgents(schedule: Readonly<AgentSchedule> | undefined) {
  return new Set(schedule?.items.map(({ conversationId }) => conversationId));
}
