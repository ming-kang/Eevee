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
  type ProjectState,
  plainText,
  QuestionId,
  type RouterActivity,
  type RouterQuestion,
  type RouterSummary,
  type RunFailureSummary,
  type Ticket,
  type TicketContent,
  type TicketWorker,
} from "@eevee/protocol";
import {
  cloneTicketAcceptance,
  ProjectIndexDoc,
  type StoredTicket,
  type StoredWorker,
} from "./docs.ts";

export const DELIBERATE_FAILURE_REASONS = new Set(["aborted", "reset"]);

const SNIPPET_CHARS = 160;

export function textSnippet(markdown: string) {
  const characters = Array.from(plainText(markdown).replace(/\s+/g, " ").trim());
  return characters.length <= SNIPPET_CHARS
    ? characters.join("")
    : `${characters.slice(0, SNIPPET_CHARS - 1).join("")}…`;
}

export function ticketContent(
  stored: Readonly<StoredTicket>,
  worker?: StoredWorker,
): TicketContent {
  return {
    title: stored.title,
    body: stored.body,
    todos: stored.todos.map((todo) => ({ ...todo })),
    ...(worker?.progress && { progress: worker.progress }),
  };
}

function toWorker({ activeTasks: _, ...worker }: StoredWorker): TicketWorker {
  return {
    ...worker,
    ...(worker.model && { model: { ...worker.model } }),
    ...(worker.failure && { failure: { ...worker.failure } }),
  };
}

export function toTicket(stored: Readonly<StoredTicket>): Ticket {
  return {
    id: stored.id,
    specVersion: stored.specVersion,
    ...(stored.closedThrough !== undefined && { closedThrough: stored.closedThrough }),
    ...(stored.acceptance && { acceptance: cloneTicketAcceptance(stored.acceptance) }),
    ...ticketContent(stored),
    ...(stored.profile === undefined ? {} : { profile: stored.profile }),
    status: stored.status,
    ...(stored.blockedReason && { blockedReason: stored.blockedReason }),
    ...(stored.aside && { aside: stored.aside }),
    workers: stored.workers.map(toWorker),
    activeTasks: stored.activeTasks,
    failedTasks: stored.failedTasks,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    revision: stored.revision,
  };
}

function extractRunFailure(live: Readonly<LiveState> | undefined): RunFailureSummary | undefined {
  const failure = live?.runFailure;
  if (live?.run !== undefined || failure === undefined) return undefined;
  if (DELIBERATE_FAILURE_REASONS.has(failure.reason)) return undefined;
  return {
    reason: failure.reason,
    ...(failure.detail === undefined ? {} : { detail: failure.detail.slice(0, 8192) }),
  };
}

function deriveRouterActivity(live: Readonly<LiveState> | undefined): RouterActivity {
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
  return routerSummary(live, agentState, index?.lastRouterReplyAt, index?.lastRouterReply);
}

export function routerSummary(
  live: Readonly<LiveState> | undefined,
  agentState: Readonly<AgentState> | undefined,
  lastReplyAt?: number,
  lastReply?: string,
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
    ...(lastReply === undefined ? {} : { lastReply }),
  };
}

export function deriveProjectActivitySummary(state: ProjectState): ProjectActivitySummary {
  const { runningTickets, blockedTickets, pendingQuestions } = state.counts;
  const { lastReply, lastReplyAt } = state.router;
  const latest = state.questions
    .filter(({ status }) => status === "pending")
    .reduce<RouterQuestion | undefined>(
      (newest, item) =>
        newest && QuestionId.number(newest.id) > QuestionId.number(item.id) ? newest : item,
      undefined,
    );
  return {
    projectId: state.projectId,
    routerActivity: state.router.activity,
    runningTicketCount: runningTickets,
    blockedTicketCount: blockedTickets,
    pendingQuestionCount: pendingQuestions,
    ...(latest && {
      latestQuestion: { id: latest.id, text: textSnippet(latest.items[0]?.question ?? "") },
    }),
    ...(lastReplyAt !== undefined && { lastRouterReplyAt: lastReplyAt }),
    ...(lastReply !== undefined && { lastRouterReply: lastReply }),
  };
}
