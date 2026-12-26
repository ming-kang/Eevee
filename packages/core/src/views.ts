import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Cursor, EntryRecord, Harness } from "@earendil-works/pi-durable";
import {
  AgentDoc,
  type AgentState,
  AssistantEntry,
  type ConversationId,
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
  type RouterQuestion,
  type RouterSummary,
  type Ticket,
  type TicketWorker,
  type TicketWorkerActivity,
  type WorkerId,
} from "@eevee/protocol";
import {
  type AgentRunFacts,
  agentRunFactsOf,
  inboxHasPendingInput,
  scheduledAgents,
} from "./agent-state.ts";
import {
  type AgentSchedule,
  AgentScheduleDoc,
  type StoredTicket,
  type StoredWorker,
} from "./docs.ts";
import type { TaskCounts } from "./task-events.ts";
import { workerConversationId } from "./ticket-workers.ts";

const SNIPPET_CHARS = 160;

export function textSnippet(markdown: string) {
  const characters = Array.from(plainText(markdown).replace(/\s+/g, " ").trim());
  return characters.length <= SNIPPET_CHARS
    ? characters.join("")
    : `${characters.slice(0, SNIPPET_CHARS - 1).join("")}…`;
}

export function workerActivity(
  worker: Pick<StoredWorker, "closedAt">,
  run: AgentRunFacts | undefined,
  pending: boolean,
): TicketWorkerActivity {
  if (worker.closedAt !== undefined) return "closed";
  if (run?.question) return "waiting";
  if (run?.running) return "running";
  return pending ? "queued" : "idle";
}

async function workerActivities(
  ticket: Readonly<StoredTicket>,
  schedule: Readonly<AgentSchedule> | undefined,
  read: (id: ConversationId) => Promise<[LiveState | undefined, InboxState | undefined]>,
) {
  const scheduled = scheduledAgents(schedule);
  const entries = await Promise.all(
    ticket.workers.map(async (worker) => {
      const id = workerConversationId(worker.id);
      const [live, inbox] = await read(id);
      const pending = scheduled.has(id) || inboxHasPendingInput(inbox);
      return [worker.id, workerActivity(worker, agentRunFactsOf(live), pending)] as const;
    }),
  );
  return new Map(entries);
}

export async function readWorkerActivities(
  reader: DocumentReader,
  ticket: Readonly<StoredTicket>,
  context: Context,
): Promise<Map<WorkerId, TicketWorkerActivity>> {
  return workerActivities(ticket, await reader.snapshot(AgentScheduleDoc, context), (id) =>
    Promise.all([reader.snapshot(LiveDoc, id, context), reader.snapshot(InboxDoc, id, context)]),
  );
}

export async function workerActivitiesInTx(
  tx: Tx,
  ticket: Readonly<StoredTicket>,
): Promise<Map<WorkerId, TicketWorkerActivity>> {
  return workerActivities(ticket, await tx.doc(AgentScheduleDoc), (id) =>
    Promise.all([tx.doc(LiveDoc, id), tx.doc(InboxDoc, id)]),
  );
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

export function routerRunStatus(
  live: Readonly<LiveState> | undefined,
): Pick<RouterSummary, "activity" | "runFailure"> {
  const { running, failure } = agentRunFactsOf(live);
  if (!failure) return { activity: running ? "running" : "idle" };
  const { reason, detail } = failure;
  return {
    activity: "failed",
    runFailure: { reason, ...(detail !== undefined && { detail: detail.slice(0, 8192) }) },
  };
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

async function readLastRouterReply(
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
  const model = routerModel(agentState);
  return {
    ...routerRunStatus(live),
    ...(model && { model }),
    ...(reply && { lastReplyAt: reply.at, lastReply: reply.text }),
  };
}

export function routerModel(agent: Readonly<AgentState> | undefined): ModelChoice | undefined {
  if (!agent?.model) return undefined;
  return {
    provider: agent.model.provider,
    modelId: agent.model.modelId,
    ...(agent.thinkingLevel !== undefined && { thinkingLevel: agent.thinkingLevel }),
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
