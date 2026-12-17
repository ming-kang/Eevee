import type { Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  type DocumentReader,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import {
  type EeveeEvent,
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
import { EventsDoc, readLatestSeq } from "./events.ts";
import { listTickets } from "./ticket-ops.ts";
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
    ...(index?.lastRouterReplyAt === undefined ? {} : { lastReplyAt: index.lastRouterReplyAt }),
  };
}

const SNAPSHOT_ATTEMPTS = 10;

export async function readProjectSnapshot(
  reader: DocumentReader,
  projectId: ProjectId,
  context: Context,
): Promise<ProjectState> {
  for (let attempt = 1; ; attempt++) {
    const seq = await readLatestSeq(reader, context);
    const [router, today, tickets, questions] = await Promise.all([
      readRouterSummary(reader, context),
      listTodaySummaries(reader, context),
      listTickets(reader, context),
      readRouterQuestions(reader, context),
    ]);
    const streams = await Promise.all(
      tickets.map((ticket) => reader.snapshot(EventsDoc, `ticket:${ticket.id}`, context)),
    );
    if ((await readLatestSeq(reader, context)) !== seq && attempt < SNAPSHOT_ATTEMPTS) continue;
    return {
      projectId,
      seq,
      router,
      today,
      tickets: tickets.map((ticket, i) => {
        const last = streams[i]?.events.at(-1);
        return summarizeTicket(
          ticket,
          last === undefined ? undefined : (JSON.parse(JSON.stringify(last)) as EeveeEvent),
        );
      }),
      questions,
    };
  }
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
