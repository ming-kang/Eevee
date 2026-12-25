import type { Context } from "@earendil-works/chord/context";
import type { JsonRepresentation } from "@earendil-works/chord/json";
import type { Usage } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  type DocumentReader,
  defineDoc,
  defineDocFamily,
  defineEntry,
  type EntryId,
  type InputEntry,
  type TaskId,
} from "@earendil-works/pi-durable";
import {
  type DailyUsageBucket,
  type InputMode,
  MAX_SERIAL,
  type ModelChoice,
  type ProjectId,
  QuestionId,
  type QuestionItem,
  type RouterQuestion,
  type RunFailureSummary,
  type TicketId,
  type WorkerId,
} from "@eevee/protocol";
import { ProjectError } from "./errors.ts";
import type { MessageReceipt, StoredDraft } from "./submissions.ts";

export type { QuestionId, QuestionItem, RouterQuestion } from "@eevee/protocol";
export { DATE_ANCHOR_ENTRY_KIND, ROUTER_RETRY_ENTRY_KIND } from "@eevee/protocol";

export const NOTICE_ENTRY_KIND = "eevee.notice";
export const RouterMessageEntry = defineEntry<{
  from: "router";
  assignmentStart?: number;
}>("eevee.router-message");
export const RouterDispatchEntry = defineEntry<{
  ticketId: TicketId;
  workerId: WorkerId;
  text: string;
  at: number;
}>("eevee.router-dispatch");

export type ProjectIndexState = {
  projectId?: ProjectId;
  pendingQuestionIds: QuestionId[];
  lastQuestion: number;
  routerInputDate?: string;
  genuiCheckedThrough?: number;
  lastRouterReplyAt?: number;
  lastRouterReply?: string;
};

export type TicketIndexState = {
  openIds: TicketId[];
  closedIds: TicketId[];
  lastTicket: number;
};

export type StoredWorker = {
  id: WorkerId;
  title: string;
  cwd: string;
  model?: ModelChoice;
  profile?: string;
  closedAt?: number;
  reply?: { entryId: number; summary?: string };
  failure?: RunFailureSummary;
  startedAt: number;
  activeTasks: number;
};

export type StoredTicket = {
  id: TicketId;
  content: string;
  closedAt?: number;
  profile?: string;
  workers: StoredWorker[];
  failedTasks: number;
  createdAt: number;
  updatedAt: number;
};

export const activeTaskCount = (ticket: Pick<StoredTicket, "workers">) =>
  ticket.workers.reduce((total, worker) => total + worker.activeTasks, 0);

export function lastSerialCounter(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_SERIAL
  ) {
    throw new ProjectError("internal_error", `Invalid ${label} serial counter.`);
  }
  return value;
}

export function nextSerialCounter(value: unknown, label: string): number {
  const last = lastSerialCounter(value, label);
  if (last >= MAX_SERIAL) {
    throw new ProjectError("internal_error", `Exhausted ${label} serial counter.`);
  }
  return last + 1;
}

export type RouterSubmissionReceipt = MessageReceipt & {
  submissionId: number;
  mode: InputMode;
};

export const RouterSubmissionsDoc = defineDoc<{
  receipts: RouterSubmissionReceipt[];
  originals?: Record<string, StoredDraft>;
}>({
  kind: "eevee.router-submissions",
  version: 1,
  scope: "session",
  initial: () => ({ receipts: [] }),
  checkpointWhen: () => true,
});

export const ProjectIndexDoc = defineDoc<ProjectIndexState>({
  kind: "eevee.project-index",
  version: 1,
  scope: "session",
  initial: () => ({ pendingQuestionIds: [], lastQuestion: 0 }),
  checkpointWhen: () => true,
});

export const TicketDoc = defineDocFamily<{ ticket?: StoredTicket }, null>({
  kind: "eevee.ticket",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({}),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

export const TicketIndexDoc = defineDoc<TicketIndexState>({
  kind: "eevee.ticket-index",
  version: 1,
  scope: "session",
  initial: () => ({ openIds: [], closedIds: [], lastTicket: 0 }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 100,
});

export const WorkQueueDoc = defineDoc<{ taskTicketIds: TicketId[] }>({
  kind: "eevee.work-queue",
  version: 1,
  scope: "session",
  initial: () => ({ taskTicketIds: [] }),
  checkpointWhen: () => true,
});

export const WorkerBindingDoc = defineDocFamily<{ ticketId?: TicketId }, null>({
  kind: "eevee.worker-binding",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({}),
  checkpointWhen: () => true,
});

type TicketDispatch = { taskId: number; workerId: WorkerId };
export const TicketDispatchesDoc = defineDocFamily<{ recent: TicketDispatch[] }, null>({
  kind: "eevee.ticket-dispatches",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ recent: [] }),
  checkpointWhen: () => true,
});

export type PendingAgentInput =
  | {
      kind: "input";
      conversationId: ConversationId;
      requestId: string;
      content: string;
      entry?: InputEntry;
      assignmentPrompt?: string;
    }
  | {
      kind: "answer";
      conversationId: ConversationId;
      questionTaskId: TaskId;
      requestId: string;
      text: string;
    };

export const AgentInputQueueDoc = defineDoc<{ items: PendingAgentInput[] }>({
  kind: "eevee.agent-input-queue",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => true,
});

export type WorkerRunState = {
  question?: { taskId: TaskId; text: string };
  assignmentEntryId?: EntryId;
  today?: string;
  reportedFailureTaskId?: TaskId;
  stopping?: true;
};

export const WorkerRunDoc = defineDoc<WorkerRunState>({
  kind: "eevee.worker-run",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => true,
});

export const RouterQuestionDoc = defineDocFamily<RouterQuestion, QuestionId | null>({
  kind: "eevee.router-question",
  version: 1,
  scope: "session",
  family: true,
  initial: (id) => {
    if (id === null) throw new ProjectError("question_not_found", "Missing question record.");
    return { id, items: [], status: "pending", createdAt: 0, updatedAt: 0 };
  },
  checkpointWhen: () => true,
});

type CompactionUsageState = {
  models: Record<string, JsonRepresentation<Usage>>;
};

export const CompactionUsageDoc = defineDoc<CompactionUsageState>({
  kind: "eevee.compaction-usage",
  version: 1,
  scope: "session",
  initial: () => ({ models: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

export type DailyUsageBucketStats = Omit<DailyUsageBucket, "date">;

export type DailyUsageState = {
  buckets: Record<string, DailyUsageBucketStats>;
  cursors: Record<string, number>;
};

export const DailyUsageDoc = defineDoc<DailyUsageState>({
  kind: "eevee.daily-usage",
  version: 1,
  scope: "session",
  initial: () => ({ buckets: {}, cursors: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

export function cloneQuestionItem(question: QuestionItem): QuestionItem {
  return {
    ...question,
    ...(question.options && { options: question.options.map((option) => ({ ...option })) }),
  };
}

export function cloneRouterQuestion(item: Readonly<RouterQuestion>): RouterQuestion {
  return {
    id: item.id,
    ...(item.ticketId === undefined ? {} : { ticketId: item.ticketId }),
    items: item.items.map(cloneQuestionItem),
    ...(item.answers === undefined ? {} : { answers: [...item.answers] }),
    status: item.status,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export async function readRouterQuestion(
  reader: DocumentReader,
  questionId: QuestionId,
  context: Context,
): Promise<RouterQuestion | undefined> {
  const item = await reader.snapshot(RouterQuestionDoc, questionId, context);
  return item?.id === questionId ? cloneRouterQuestion(item) : undefined;
}

export async function readRouterQuestions(
  reader: DocumentReader,
  context: Context,
  scope: "all" | "pending" = "all",
): Promise<RouterQuestion[]> {
  const index = await reader.snapshot(ProjectIndexDoc, context);
  if (!index) return [];
  let order: readonly QuestionId[];
  if (scope === "pending") {
    order = index.pendingQuestionIds;
  } else {
    const count = lastSerialCounter(index.lastQuestion, "Question");
    const all: QuestionId[] = [];
    for (let serial = 1; serial <= count; serial++) all.push(QuestionId.from(serial));
    order = all;
  }
  const items = await Promise.all(
    order.map((questionId) => readRouterQuestion(reader, questionId, context)),
  );
  return items.filter((item): item is RouterQuestion => item !== undefined);
}
