import type { Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  type AgentState,
  type DocumentReader,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import {
  type ModelChoice,
  type ProjectActivitySummary,
  type ProjectId,
  type ProjectState,
  type RouterActivity,
  type RouterSummary,
  type RunFailureSummary,
  summarizeTicket,
} from "@eevee/protocol";
import { ProjectIndexDoc, readRouterQuestions } from "./docs.ts";
import { listStoredTickets } from "./ticket-store.ts";
import { listTodaySummaries } from "./today-ops.ts";

export const DELIBERATE_FAILURE_REASONS = new Set(["aborted", "reset"]);

function extractRunFailure(live: Readonly<LiveState> | undefined): RunFailureSummary | undefined {
  const failure = live?.runFailure;
  if (live?.run !== undefined || failure === undefined) return undefined;
  if (DELIBERATE_FAILURE_REASONS.has(failure.reason)) return undefined;
  return {
    reason: failure.reason,
    ...(failure.detail === undefined ? {} : { detail: failure.detail }),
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

export async function loadProjectView(
  reader: DocumentReader,
  projectId: ProjectId,
  context: Context,
): Promise<ProjectState> {
  const [router, today, tickets, questions] = await Promise.all([
    readRouterSummary(reader, context),
    listTodaySummaries(reader, context),
    listStoredTickets(reader, context),
    readRouterQuestions(reader, context),
  ]);
  return { projectId, seq: 0, router, today, tickets: tickets.map(summarizeTicket), questions };
}

export function deriveProjectActivitySummary(state: ProjectState): ProjectActivitySummary {
  let runningTicketCount = 0;
  let failedCount = state.router.activity === "failed" ? 1 : 0;
  for (const ticket of state.tickets) {
    if (ticket.status === "running" || ticket.status === "stopping") runningTicketCount++;
    else if (ticket.status === "failed") failedCount++;
  }
  let pendingQuestionCount = 0;
  for (const item of state.questions) {
    if (item.status === "pending") pendingQuestionCount++;
  }
  return {
    projectId: state.projectId,
    routerActivity: state.router.activity,
    runningTicketCount,
    pendingQuestionCount,
    ...(state.router.lastReplyAt !== undefined && { lastRouterReplyAt: state.router.lastReplyAt }),
    failedCount,
  };
}
