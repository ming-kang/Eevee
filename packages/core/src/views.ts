import type { Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  type AgentState,
  type DocumentReader,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import type {
  ModelChoice,
  ProjectActivitySummary,
  ProjectState,
  RouterActivity,
  RouterSummary,
  RunFailureSummary,
} from "@eevee/protocol";
import { ProjectIndexDoc } from "./docs.ts";

export const DELIBERATE_FAILURE_REASONS = new Set(["aborted", "reset"]);

function extractRunFailure(live: Readonly<LiveState> | undefined): RunFailureSummary | undefined {
  const failure = live?.runFailure;
  if (live?.run !== undefined || failure === undefined) return undefined;
  if (DELIBERATE_FAILURE_REASONS.has(failure.reason)) return undefined;
  return {
    reason: failure.reason,
    ...(failure.detail === undefined ? {} : { detail: failure.detail.slice(0, 8192) }),
  };
}

export function deriveRouterActivity(live: Readonly<LiveState> | undefined): RouterActivity {
  if (live?.run !== undefined) return "running";
  if (live?.runFailure !== undefined && !DELIBERATE_FAILURE_REASONS.has(live.runFailure.reason)) {
    return "failed";
  }
  return "idle";
}

export async function readRouterSummary(
  reader: DocumentReader,
  context: Context,
): Promise<RouterSummary> {
  const [live, agentState, index] = await Promise.all([
    reader.snapshot(LiveDoc, ROOT_CONVERSATION_ID, context),
    reader.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context),
    reader.snapshot(ProjectIndexDoc, context),
  ]);
  return routerSummary(live, agentState, index?.lastRouterReplyAt);
}

export function routerSummary(
  live: Readonly<LiveState> | undefined,
  agentState: Readonly<AgentState> | undefined,
  lastReplyAt?: number,
): RouterSummary {
  const activity = deriveRouterActivity(live);
  const runFailure = activity === "failed" ? extractRunFailure(live) : undefined;
  const model: ModelChoice | undefined =
    agentState?.model === undefined
      ? undefined
      : {
          provider: agentState.model.provider,
          modelId: agentState.model.modelId,
          ...(agentState.thinkingLevel === undefined
            ? {}
            : { thinkingLevel: agentState.thinkingLevel }),
        };
  return {
    activity,
    ...(model === undefined ? {} : { model }),
    ...(runFailure === undefined ? {} : { runFailure }),
    ...(lastReplyAt === undefined ? {} : { lastReplyAt }),
  };
}

export function deriveProjectActivitySummary(state: ProjectState): ProjectActivitySummary {
  const { runningTickets, pendingQuestions, failedTickets } = state.counts;
  return {
    projectId: state.projectId,
    routerActivity: state.router.activity,
    runningTicketCount: runningTickets,
    pendingQuestionCount: pendingQuestions,
    ...(state.router.lastReplyAt !== undefined && { lastRouterReplyAt: state.router.lastReplyAt }),
    failedCount: failedTickets + (state.router.activity === "failed" ? 1 : 0),
  };
}
