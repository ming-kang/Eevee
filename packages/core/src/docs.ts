import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type DocumentReader,
  defineDoc,
  defineDocFamily,
  defineEntry,
  type EntryId,
  type InputEntry,
  type SubmissionId,
  type TaskId,
} from "@earendil-works/pi-durable";
import {
  type DailyUsageBucket,
  type InputMode,
  MAX_SERIAL,
  type ModelChoice,
  type NoticeData,
  type ProjectId,
  QuestionId,
  type QuestionItem,
  ROUTER_MESSAGE_ENTRY_KIND,
  type RouterDraft,
  type RouterMessageData,
  type RouterQuestion,
  type RunFailureSummary,
  type TicketId,
  type WorkerId,
  type WorkerProfile,
  type WorkerReplyNoticeData,
} from "@eevee/protocol";
import { ProjectError } from "./errors.ts";

export type { QuestionId, QuestionItem, RouterQuestion } from "@eevee/protocol";

export const NoticeEntry = defineEntry<NoticeData>("eevee.notice");
export const RouterMessageEntry = defineEntry<RouterMessageData>(ROUTER_MESSAGE_ENTRY_KIND);
export const RouterDispatchEntry = defineEntry<{
  ticketId: TicketId;
  workerId: WorkerId;
  text: string;
  at: number;
  fingerprint?: string;
}>("eevee.router-dispatch");

export type ProjectIndexState = {
  projectId?: ProjectId;
  pendingQuestionIds: QuestionId[];
  lastQuestion: number;
  genuiCheckedThrough?: number;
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
  profile?: WorkerProfile;
  closedAt?: number;
  reply?: { entryId: number; summary?: string };
  failure?: RunFailureSummary;
  editedPaths?: string[];
  startedAt: number;
  updatedAt: number;
};

export type TicketRecord = {
  id: TicketId;
  content: string;
  revision: number;
  closedAt?: number;
  workerIds: WorkerId[];
  createdAt: number;
  contentUpdatedAt: number;
  updatedAt: number;
};

export type StoredTicket = TicketRecord & { workers: StoredWorker[] };

export type TicketChange = {
  id: TicketId;
  title: string;
  revision: number;
  changed: boolean;
};

export const TicketReceiptDoc = defineDocFamily<
  {
    receipt?: { fingerprint: string; result: TicketChange };
  },
  null
>({
  kind: "eevee.ticket-receipt",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({}),
  checkpointWhen: () => true,
});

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

export const RouterReceiptDoc = defineDocFamily<
  {
    receipt?: { submissionId: SubmissionId; fingerprint: string; mode: InputMode };
  },
  null
>({
  kind: "eevee.router-receipt",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({}),
  checkpointWhen: () => true,
});

export const RouterReturnsDoc = defineDoc<{
  pending: Record<string, { id: SubmissionId; requestId?: string; draft: RouterDraft }>;
}>({
  kind: "eevee.router-returns",
  version: 1,
  scope: "session",
  initial: () => ({ pending: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

export const ProjectIndexDoc = defineDoc<ProjectIndexState>({
  kind: "eevee.project-index",
  version: 1,
  scope: "session",
  initial: () => ({ pendingQuestionIds: [], lastQuestion: 0 }),
  checkpointWhen: () => true,
});

export const TicketDoc = defineDocFamily<{ ticket?: TicketRecord }, null>({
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

export type AgentInput = {
  conversationId: ConversationId;
  requestId: string;
  content: string;
} & ({ kind: "assignment" } | { kind: "message" } | { kind: "task"; entry: InputEntry });

export type ReplyBatch = {
  ticketId: TicketId;
  turn?: EntryId;
  heldBy?: EntryId;
  waiting: { workerId: WorkerId; requestId: string }[];
  replies: WorkerReplyNoticeData[];
};

export type AgentSchedule = {
  batches?: ReplyBatch[];
  items: AgentInput[];
  deliveryFrom: Record<string, EntryId>;
};

export const AgentScheduleDoc = defineDoc<AgentSchedule>({
  kind: "eevee.agent-schedule",
  version: 1,
  scope: "session",
  initial: () => ({ items: [], deliveryFrom: {} }),
  checkpointWhen: () => true,
});

export type WorkerRunState = {
  ticketId?: TicketId;
  worker?: StoredWorker;
  assignmentEntryId?: EntryId;
  directoryFailure?: { taskId: TaskId; detail: string };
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

export type StoredRouterQuestion = RouterQuestion & { askTaskId?: TaskId };

export const RouterQuestionDoc = defineDocFamily<StoredRouterQuestion, QuestionId | null>({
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

export const CompactionTotalsDoc = defineDoc<{ totalTokens: number; cost: number }>({
  kind: "eevee.compaction-totals",
  version: 1,
  scope: "session",
  initial: () => ({ totalTokens: 0, cost: 0 }),
  checkpointWhen: () => true,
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
