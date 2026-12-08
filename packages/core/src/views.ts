import type { Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  type DocumentReader,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import type {
  ModelChoice,
  ProjectActivitySummary,
  ProjectId,
  ProjectState,
  RouterActivity,
  RouterSummary,
  RunFailureSummary,
} from "@eevee/protocol";
import { readInboxItems, readProjectIndex } from "./docs.ts";
import { listNotes } from "./note-ops.ts";
import { listTickets } from "./ticket-ops.ts";
import { listWorkers } from "./worker-ops.ts";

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
  const [live, agentState] = await Promise.all([
    reader.snapshot(LiveDoc, ROOT_CONVERSATION_ID, context),
    reader.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context),
  ]);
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
  };
}

export async function readProjectState(
  reader: DocumentReader,
  projectId: ProjectId,
  version: number,
  context: Context,
): Promise<ProjectState> {
  const index = await readProjectIndex(reader, context);
  const [router, notes, tickets, workers, inbox] = await Promise.all([
    readRouterSummary(reader, context),
    listNotes(reader, context),
    listTickets(reader, context),
    listWorkers(reader, context, index?.workerIds ?? []),
    readInboxItems(reader, context, index),
  ]);
  return { projectId, version, router, notes, tickets, workers, inbox };
}

export function deriveProjectActivitySummary(state: ProjectState): ProjectActivitySummary {
  let runningWorkerCount = 0;
  let failedCount = state.router.activity === "failed" ? 1 : 0;
  for (const worker of state.workers) {
    if (worker.status === "running" || worker.status === "stopping") runningWorkerCount++;
    else if (worker.status === "failed") failedCount++;
  }
  let pendingInboxCount = 0;
  for (const item of state.inbox) {
    if (item.status === "pending") pendingInboxCount++;
  }
  return {
    projectId: state.projectId,
    routerActivity: state.router.activity,
    ...(state.quiescent === undefined ? {} : { quiescent: state.quiescent }),
    runningWorkerCount,
    pendingInboxCount,
    failedCount,
  };
}
