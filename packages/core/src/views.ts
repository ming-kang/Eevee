import type { Context } from "@earendil-works/chord/context";
import type {
  Conversation,
  Cursor,
  EntryRecord,
  Harness,
  TaskId,
} from "@earendil-works/pi-durable";
import {
  AgentDoc,
  type AgentState,
  AssistantEntry,
  type DocumentReader,
  InboxDoc,
  type InboxState,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  extractContentText,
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
  type TicketWorker,
  type TicketWorkerActivity,
  type WorkerId,
} from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, WorkerWakeQueueDoc } from "./docs.ts";
import type { TaskCounts } from "./task-events.ts";
import { workerConversationId } from "./ticket-workers.ts";

export const DELIBERATE_FAILURE_REASONS = new Set(["aborted", "reset"]);

const SNIPPET_CHARS = 160;

export function textSnippet(markdown: string) {
  const characters = Array.from(plainText(markdown).replace(/\s+/g, " ").trim());
  return characters.length <= SNIPPET_CHARS
    ? characters.join("")
    : `${characters.slice(0, SNIPPET_CHARS - 1).join("")}…`;
}

export function pendingQuestionOf(
  live: Pick<LiveState, "run" | "tools"> | undefined,
): { taskId: TaskId; text: string } | undefined {
  const slot = (live?.tools ?? []).find(
    (item) =>
      item.name === "ask_router" &&
      item.taskId !== undefined &&
      (item.status === "sleeping" || item.status === "waiting"),
  );
  if (slot?.taskId === undefined) return undefined;
  const details = slot.details as { question?: unknown } | undefined;
  return {
    taskId: slot.taskId,
    text: typeof details?.question === "string" ? details.question : "",
  };
}

export function isWaitingOnQuestion(live: Pick<LiveState, "run" | "tools"> | undefined): boolean {
  return pendingQuestionOf(live) !== undefined;
}

export function workerActivityFromState(
  worker: Pick<StoredWorker, "closedAt">,
  live: Pick<LiveState, "run" | "tools"> | undefined,
  hasPendingInput = false,
): TicketWorkerActivity {
  if (worker.closedAt !== undefined) return "closed";
  if (isWaitingOnQuestion(live)) return "waiting";
  if (live?.run !== undefined) return "running";
  if (hasPendingInput) return "queued";
  return "idle";
}

export function inboxHasPendingInput(inbox: InboxState | undefined): boolean {
  return inbox?.items.some((item) => item.mode !== "write") ?? false;
}

export async function readWorkerActivities(
  reader: DocumentReader,
  ticket: Readonly<StoredTicket>,
  context: Context,
): Promise<Map<WorkerId, TicketWorkerActivity>> {
  const queue = await reader.snapshot(WorkerWakeQueueDoc, context);
  const waking = new Set(queue?.items.map((item) => item.conversationId));
  const entries = await Promise.all(
    ticket.workers.map(async (worker) => {
      const id = workerConversationId(worker.id);
      const [live, inbox] = await Promise.all([
        reader.snapshot(LiveDoc, id, context),
        reader.snapshot(InboxDoc, id, context),
      ]);
      return [
        worker.id,
        workerActivityFromState(worker, live, waking.has(id) || inboxHasPendingInput(inbox)),
      ] as const;
    }),
  );
  return new Map(entries);
}

export async function workerActivitiesInTx(
  tx: Tx,
  ticket: Readonly<StoredTicket>,
): Promise<Map<WorkerId, TicketWorkerActivity>> {
  const queue = await tx.doc(WorkerWakeQueueDoc);
  const waking = new Set(queue.items.map((item) => item.conversationId));
  const entries = await Promise.all(
    ticket.workers.map(async (worker) => {
      const id = workerConversationId(worker.id);
      const [live, inbox] = await Promise.all([tx.doc(LiveDoc, id), tx.doc(InboxDoc, id)]);
      return [
        worker.id,
        workerActivityFromState(worker, live, waking.has(id) || inboxHasPendingInput(inbox)),
      ] as const;
    }),
  );
  return new Map(entries);
}

function toWorker(
  { editedPaths: _, ...worker }: StoredWorker,
  activity: TicketWorkerActivity,
): TicketWorker {
  return {
    ...worker,
    activity,
    ...(worker.model && { model: { ...worker.model } }),
    ...(worker.reply && { reply: { ...worker.reply } }),
    ...(worker.failure && { failure: { ...worker.failure } }),
  };
}

export function toTicket(
  stored: Readonly<StoredTicket>,
  activities: ReadonlyMap<WorkerId, TicketWorkerActivity> | undefined,
  taskCounts: TaskCounts,
): Ticket {
  return {
    id: stored.id,
    content: stored.content,
    ...(stored.closedAt === undefined ? {} : { closedAt: stored.closedAt }),
    ...(stored.profile === undefined ? {} : { profile: stored.profile }),
    workers: stored.workers.map((worker) =>
      toWorker(
        worker,
        activities?.get(worker.id) ?? (worker.closedAt === undefined ? "idle" : "closed"),
      ),
    ),
    activeTasks: taskCounts.activeTasks,
    failedTasks: taskCounts.failedTasks,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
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

export function visibleReply(
  entry: EntryRecord,
  readable: (reply: string) => string = (text) => text,
): { at: number; text: string } | undefined {
  let reply: { at: number; text: string } | undefined;
  for (const message of entry.model ?? []) {
    if (
      message.role !== "assistant" ||
      message.stopReason === "toolUse" ||
      message.stopReason === "error" ||
      message.stopReason === "aborted"
    ) {
      continue;
    }
    const text = extractContentText(message.content);
    if (!text.trim()) continue;
    const at = typeof message.timestamp === "number" ? message.timestamp : Date.now();
    reply = { at: Math.max(reply?.at ?? 0, at), text: textSnippet(readable(text)) };
  }
  return reply;
}

export async function readLastRouterReply(
  root: Conversation | undefined,
  readable: ((reply: string) => string) | undefined,
  context: Context,
): Promise<{ at: number; text: string } | undefined> {
  if (!root) return undefined;
  let cursor: Cursor | undefined;
  for (let pageIndex = 0; pageIndex < 8; pageIndex++) {
    const page = await root.entries({ order: "descending" }, 32, cursor, context);
    for (const item of page.items) {
      if (!AssistantEntry.is(item)) continue;
      const reply = visibleReply(item, readable);
      if (reply) return reply;
    }
    if (!page.next) return undefined;
    cursor = page.next;
  }
  return undefined;
}

export async function readRouterSummary(
  harness: Harness,
  context: Context,
  readable?: (reply: string) => string,
): Promise<RouterSummary> {
  const [live, agentState, root] = await Promise.all([
    harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, context),
    harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context),
    harness.conversation(ROOT_CONVERSATION_ID, context),
  ]);
  const reply = await readLastRouterReply(root, readable, context);
  return routerSummary(live, agentState, reply?.at, reply?.text);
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
  const { runningTickets, pendingQuestions } = state.counts;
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
    pendingQuestionCount: pendingQuestions,
    ...(latest && {
      latestQuestion: { id: latest.id, text: textSnippet(latest.items[0]?.question ?? "") },
    }),
    ...(lastReplyAt === undefined ? {} : { lastRouterReplyAt: lastReplyAt }),
    ...(lastReply === undefined ? {} : { lastRouterReply: lastReply }),
  };
}
