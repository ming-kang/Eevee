import type { Context } from "@earendil-works/chord/context";
import type { JsonRepresentation } from "@earendil-works/chord/json";
import type { Usage } from "@earendil-works/pi-ai";
import {
  type DocumentReader,
  defineDoc,
  defineDocFamily,
  defineEntry,
  type TaskId,
} from "@earendil-works/pi-durable";
import {
  type InputMode,
  MAX_SERIAL,
  QuestionId,
  type QuestionItem,
  type RouterQuestion,
  type TicketAcceptance,
  type TicketId,
  type TicketStatus,
  type TicketTodo,
  type TicketWorker,
  type TodayNode,
  type WorkerId,
} from "@eevee/protocol";
import { ProjectError } from "./errors.ts";
import type { MessageReceipt, RouterDraft } from "./submissions.ts";

export type { QuestionId, QuestionItem, RouterQuestion } from "@eevee/protocol";

export const NOTICE_ENTRY_KIND = "eevee.notice";
export const DATE_ANCHOR_ENTRY_KIND = "eevee.date-anchor";
export const ROUTER_MESSAGE_ENTRY_KIND = "eevee.router-message";
export const ROUTER_RETRY_ENTRY_KIND = "eevee.router-retry";
export const RouterDispatchEntry = defineEntry<{
  callId: string;
  ticketId: TicketId;
  workerId: WorkerId;
  dispatchNo: number;
  text: string;
  at: number;
}>("eevee.router-dispatch");

export type ProjectIndexState = {
  pendingQuestionIds: QuestionId[];
  lastQuestion: number;
  lastNode: number;
  nextTicketQueueSeq?: number;
  routerInputDate?: string;
  todayDays: { date: string; allocated: number }[];
  routerTodayRead?: { date: string; revision: number };
  lastRouterReplyAt?: number;
};

export type TicketIndexState = {
  ids: TicketId[];
  openIds: TicketId[];
  failedCount: number;
  lastTicket: number;
};

export type StoredWorker = TicketWorker & { activeTasks: number };

export type StoredTicket = {
  id: TicketId;
  title: string;
  body: string;
  todos: TicketTodo[];
  status: TicketStatus;
  specVersion: number;
  profile?: string;
  workers: StoredWorker[];
  activeTasks: number;
  failedTasks: number;
  acceptance?: TicketAcceptance;
  closedThrough?: number;
  createdAt: number;
  updatedAt: number;
  revision: number;
  wholeStopRequested?: true;
  lastCloseRevision?: number;
  lastTodo: number;
};

export function lastSerialCounter(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_SERIAL
  ) {
    throw new ProjectError("invalid_action", `Invalid ${label} serial counter.`);
  }
  return value;
}

export function nextSerialCounter(value: unknown, label: string): number {
  const last = lastSerialCounter(value, label);
  if (last >= MAX_SERIAL) {
    throw new ProjectError("invalid_action", `Exhausted ${label} serial counter.`);
  }
  return last + 1;
}

export function lastNodeSerial(index: Readonly<ProjectIndexState>): number {
  const last = lastSerialCounter(index.lastNode, "Today node");
  const allocated = index.todayDays.reduce((sum, day) => sum + day.allocated, 0);
  if (last !== allocated) {
    throw new ProjectError(
      "invalid_action",
      "Today node serial counter disagrees with allocation history.",
    );
  }
  return last;
}

export type RouterSubmissionReceipt = MessageReceipt & {
  submissionId: number;
  mode: InputMode;
};

export const RouterSubmissionsDoc = defineDoc<{
  receipts: RouterSubmissionReceipt[];
  originals?: Record<string, RouterDraft>;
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
  initial: () => ({ pendingQuestionIds: [], lastQuestion: 0, lastNode: 0, todayDays: [] }),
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
  initial: () => ({ ids: [], openIds: [], failedCount: 0, lastTicket: 0 }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 100,
});

export const WorkQueueDoc = defineDoc<{ ticketIds: TicketId[]; taskTicketIds: TicketId[] }>({
  kind: "eevee.work-queue",
  version: 1,
  scope: "session",
  initial: () => ({ ticketIds: [], taskTicketIds: [] }),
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

export type TicketCloser = "router" | "user";

export type TicketReceipt = MessageReceipt & {
  workerId: WorkerId;
  dispatchNo: number;
  reported?: true;
};
export const TicketSubmissionsDoc = defineDocFamily<{ receipts: TicketReceipt[] }, null>({
  kind: "eevee.ticket-submissions",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ receipts: [] }),
  checkpointWhen: () => true,
});

type WorkerExecution =
  | { kind: "queued"; seq: number; inputs: string[]; noticed?: boolean }
  | { kind: "running" }
  | { kind: "waiting"; taskId: TaskId; text: string }
  | { kind: "stopping" }
  | { kind: "ended" };

export type WorkerRunState = {
  execution: WorkerExecution;
  resumeTaskId?: TaskId;
  today?: string;
  specVersionRead?: number;
  pendingSpecChange?: true;
  outcome?: "done" | "blocked";
  stopBy?: TicketCloser;
  editedPaths?: string[];
  runStartedAt?: number;
};

export const WorkerRunDoc = defineDoc<WorkerRunState>({
  kind: "eevee.worker-run",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ execution: { kind: "running" } }),
  checkpointWhen: () => true,
});

export type TodayPageState = {
  nodes: TodayNode[];
  revision: number;
  updatedAt: number;
};

export const TodayDoc = defineDocFamily<TodayPageState, null>({
  kind: "eevee.today",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ nodes: [], revision: 0, updatedAt: 0 }),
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

type DreamerUsageState = {
  models: Record<string, JsonRepresentation<Usage>>;
};

export const DreamerUsageDoc = defineDoc<DreamerUsageState>({
  kind: "eevee.dreamer-usage",
  version: 1,
  scope: "session",
  initial: () => ({ models: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

export type DailyUsageBucketStats = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
  turns: number;
};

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

export function cloneTicketAcceptance(record: Readonly<TicketAcceptance>): TicketAcceptance {
  return {
    ...record,
    reportWorkers: [...record.reportWorkers],
    ...(record.artifacts && { artifacts: record.artifacts.map((item) => ({ ...item })) }),
  };
}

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

export function readProjectIndex(reader: DocumentReader, context: Context) {
  return reader.snapshot(ProjectIndexDoc, context);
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
  const index = await readProjectIndex(reader, context);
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
