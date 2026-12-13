import type { Context } from "@earendil-works/chord/context";
import type { JsonRepresentation } from "@earendil-works/chord/json";
import type { Usage } from "@earendil-works/pi-ai";
import {
  type DocumentReader,
  defineDoc,
  defineDocFamily,
  type UserInput,
} from "@earendil-works/pi-durable";
import type {
  InboxId,
  InboxItem,
  InboxPayload,
  QuestionItem,
  Ticket,
  TodayNode,
} from "@eevee/protocol";

export type { InboxId, InboxItem, InboxPayload, QuestionItem } from "@eevee/protocol";

export const NOTICE_ENTRY_KIND = "eevee.notice";
export const DATE_ANCHOR_ENTRY_KIND = "eevee.date-anchor";
export const ROUTER_MESSAGE_ENTRY_KIND = "eevee.router-message";
export const ROUTER_RETRY_ENTRY_KIND = "eevee.router-retry";

export type ProjectIndexState = {
  inboxOrder: InboxId[];
  pendingInboxIds?: InboxId[];
  nextInboxSeq: number;
  nextTicketQueueSeq?: number;
  routerInputDate?: string;
  todayDates?: string[];
  routerTodayRead?: { date: string; revision: number };
};

export type InboxItemDocState = InboxItem;

export type StoredTicket = Ticket & {
  specVersion: number;
  nextTodoSeq: number;
};

export type RouterSubmissionMode = "steer" | "followUp";

export type RouterSubmissionReceipt = {
  requestId: string;
  fingerprint: string;
  submissionId: number;
  mode: RouterSubmissionMode;
  createdAt: number;
};

export const ROUTER_SUBMISSION_RECEIPT_LIMIT = 200;
export const ROUTER_SUBMISSION_RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const RouterSubmissionsDoc = defineDoc<{ receipts: RouterSubmissionReceipt[] }>({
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
  initial: () => ({ inboxOrder: [], nextInboxSeq: 1 }),
  checkpointWhen: () => true,
});

export const TicketsDoc = defineDoc<{ tickets: StoredTicket[] }>({
  kind: "eevee.ticket-board",
  version: 1,
  scope: "session",
  initial: () => ({ tickets: [] }),
  checkpointWhen: () => true,
});

export type TicketCloser = "router" | "user";

export type WorkerInput = { from: TicketCloser; content: JsonRepresentation<UserInput> };

export type TicketRunState = {
  pendingPrompt?: WorkerInput[] | string;
  pendingPromptFrom?: "router";
  queueSeq?: number;
  today?: string;
  specVersionRead?: number;
  outcome?: "done" | "blocked";
  stopBy?: TicketCloser;
  closeAs?: "stopped" | "done";
  editedPaths?: string[];
  runStartedAt?: number;
  queuedNoticed?: boolean;
};

export const TicketRunDoc = defineDocFamily<TicketRunState, null>({
  kind: "eevee.ticket-run",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({}),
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

export const InboxItemDoc = defineDocFamily<InboxItemDocState, null>({
  kind: "eevee.inbox",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({
    id: "inb-1" as InboxId,
    kind: "question",
    status: "pending",
    payload: { kind: "question", items: [] },
    createdAt: 0,
    updatedAt: 0,
  }),
  checkpointWhen: () => true,
});

export type CompactionUsageState = {
  models: Record<string, JsonRepresentation<Usage>>;
};

export const CompactionUsageDoc = defineDoc<CompactionUsageState>({
  kind: "eevee.compaction-usage",
  version: 1,
  scope: "session",
  initial: () => ({ models: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

export type MemorySummariesState = {
  projectionVersion: number;
  summaries: Record<string, string>;
  failures: Record<string, { count: number; nextRetryAt: number; lastError: string }>;
  usage: Record<string, JsonRepresentation<Usage>>;
};

export const MemorySummariesDoc = defineDoc<MemorySummariesState>({
  kind: "eevee.memory-summaries",
  version: 1,
  scope: "session",
  initial: () => ({ projectionVersion: 0, summaries: {}, failures: {}, usage: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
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

export function cloneQuestionItem(question: QuestionItem): QuestionItem {
  return {
    ...question,
    ...(question.options === undefined
      ? {}
      : {
          options: question.options.map((option) =>
            typeof option === "string" ? option : { ...option },
          ),
        }),
  };
}

export function cloneInboxItemDoc(item: Readonly<InboxItemDocState>): InboxItem {
  let payload: InboxPayload;
  if (item.payload.kind === "question") {
    payload = {
      kind: "question",
      items: item.payload.items.map(cloneQuestionItem),
      ...(item.payload.answers === undefined ? {} : { answers: [...item.payload.answers] }),
    };
  } else if (item.payload.kind === "review") {
    payload = {
      kind: "review",
      summary: item.payload.summary,
      ...(item.payload.answerRef === undefined
        ? {}
        : {
            answerRef: {
              conversationId: item.payload.answerRef.conversationId,
              entryId: item.payload.answerRef.entryId,
            },
          }),
      ...(item.payload.response === undefined ? {} : { response: item.payload.response }),
    };
  } else {
    payload = {
      kind: "failure",
      message: item.payload.message,
      ...(item.payload.detail === undefined ? {} : { detail: item.payload.detail }),
      ...(item.payload.response === undefined ? {} : { response: item.payload.response }),
    };
  }
  return {
    id: item.id,
    ...(item.ticketId === undefined ? {} : { ticketId: item.ticketId }),
    kind: item.kind,
    status: item.status,
    payload,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export async function readProjectIndex(
  reader: DocumentReader,
  context: Context,
): Promise<ProjectIndexState | undefined> {
  const index = await reader.snapshot(ProjectIndexDoc, context);
  if (index === undefined) return undefined;
  return {
    inboxOrder: [...index.inboxOrder],
    ...(index.pendingInboxIds === undefined ? {} : { pendingInboxIds: [...index.pendingInboxIds] }),
    nextInboxSeq: index.nextInboxSeq,
    ...(index.nextTicketQueueSeq === undefined
      ? {}
      : { nextTicketQueueSeq: index.nextTicketQueueSeq }),
    ...(index.routerInputDate === undefined ? {} : { routerInputDate: index.routerInputDate }),
    ...(index.todayDates === undefined ? {} : { todayDates: [...index.todayDates] }),
    ...(index.routerTodayRead === undefined
      ? {}
      : { routerTodayRead: { ...index.routerTodayRead } }),
  };
}

export async function readInboxItem(
  reader: DocumentReader,
  inboxId: InboxId,
  context: Context,
): Promise<InboxItemDocState | undefined> {
  const item = await reader.snapshot(InboxItemDoc, inboxId, context);
  return item === undefined ? undefined : cloneInboxItemDoc(item);
}

export async function readInboxItems(
  reader: DocumentReader,
  context: Context,
  index?: ProjectIndexState,
): Promise<InboxItemDocState[]> {
  const resolved = index ?? (await readProjectIndex(reader, context));
  const order = resolved?.inboxOrder;
  if (order === undefined || order.length === 0) return [];
  const items = await Promise.all(order.map((inboxId) => readInboxItem(reader, inboxId, context)));
  return items.filter((item): item is InboxItemDocState => item !== undefined);
}
