import type { Context } from "@earendil-works/chord/context";
import type { JsonRepresentation } from "@earendil-works/chord/json";
import type { Usage } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  type DocumentReader,
  defineDoc,
  defineDocFamily,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import type { ModelChoice } from "@eevee/agent";
import type {
  QuestionItem as ProtocolQuestionItem,
  TicketTodoItem as ProtocolTicketTodoItem,
  QuestionRecord as QuestionDocState,
  QuestionId,
  TicketRecord as TicketDocState,
  TicketId,
  TicketStatus,
  TicketTodoStatus,
  WorkerId,
  WorkerStatus,
} from "@eevee/protocol";

export const NOTICE_ENTRY_KIND = "eevee.notice";

export type {
  QuestionDocState,
  QuestionId,
  TicketDocState,
  TicketId,
  TicketStatus,
  TicketTodoStatus,
  WorkerId,
  WorkerStatus,
};

export type TicketTodoItem = Readonly<ProtocolTicketTodoItem>;
export type QuestionItem = Readonly<ProtocolQuestionItem>;

export type PendingStart = {
  workerId: WorkerId;
  requestId: string;
};

export type ProjectBoardState = {
  nextQuestionSeq: number;
  workerOrder: WorkerId[];
  ticketOrder: TicketId[];
  questionOrder: QuestionId[];
  pendingStarts: PendingStart[];
  workerByConversation?: Record<string, WorkerId>;
};

export type WorkerDocState = {
  id: WorkerId;
  ticketId: TicketId;
  name: string;
  cwd: string;
  conversationId: ConversationId;
  profile?: string;
  model?: ModelChoice;
  reportedFailure?: TaskId;
  createdAt: number;
  closedAt?: number;
};

export type WorkerRecord = WorkerDocState & {
  readonly status: WorkerStatus;
};
export type TicketRecord = TicketDocState;
export type QuestionRecord = QuestionDocState;

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

function randomBase36Suffix(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) {
    out += ID_ALPHABET[byte % ID_ALPHABET.length];
  }
  return out;
}

function toIdSet(
  existingIds?: ReadonlySet<string> | readonly string[],
): ReadonlySet<string> | undefined {
  if (existingIds === undefined) return undefined;
  return "has" in existingIds ? existingIds : new Set(existingIds);
}

export function generateWorkerId(existingIds?: ReadonlySet<string> | readonly string[]): WorkerId {
  const existing = toIdSet(existingIds);
  for (;;) {
    const candidate = `worker-${randomBase36Suffix()}` as WorkerId;
    if (existing === undefined || !existing.has(candidate)) return candidate;
  }
}

export function generateTicketId(existingIds?: ReadonlySet<string> | readonly string[]): TicketId {
  const existing = toIdSet(existingIds);
  for (;;) {
    const candidate = `ticket-${randomBase36Suffix()}` as TicketId;
    if (existing === undefined || !existing.has(candidate)) return candidate;
  }
}

export {
  type IdResolution,
  resolveTicketId,
  resolveWorkerId,
  resolveWorkerOrTicketTarget,
  type WorkerOrTicketResolution,
} from "./id-resolution.ts";

export const ProjectBoardDoc = defineDoc<ProjectBoardState>({
  kind: "eevee.project-board",
  version: 1,
  scope: "session",
  initial: () => ({
    nextQuestionSeq: 1,
    workerOrder: [],
    ticketOrder: [],
    questionOrder: [],
    pendingStarts: [],
    workerByConversation: {},
  }),
  checkpointWhen: () => true,
});

export const WorkerDoc = defineDocFamily<WorkerDocState, null>({
  kind: "eevee.worker",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({
    id: "worker-000000" as WorkerId,
    ticketId: "ticket-000000" as TicketId,
    name: "",
    cwd: "",
    conversationId: 0 as ConversationId,
    createdAt: 0,
  }),
  checkpointWhen: () => true,
});

export const TicketDoc = defineDocFamily<TicketDocState, null>({
  kind: "eevee.ticket",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({
    id: "ticket-000000" as TicketId,
    title: "",
    body: "",
    todos: [],
    status: "draft",
    createdAt: 0,
    updatedAt: 0,
  }),
  checkpointWhen: () => true,
});

export const QuestionDoc = defineDocFamily<QuestionDocState, null>({
  kind: "eevee.question",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({
    id: "q0" as QuestionId,
    items: [],
    askedAt: 0,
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

export async function readBoard(
  reader: DocumentReader,
  context: Context,
): Promise<ProjectBoardState | undefined> {
  const board = await reader.snapshot(ProjectBoardDoc, context);
  return board === undefined ? undefined : { ...board };
}

export async function readWorker(
  reader: DocumentReader,
  workerId: WorkerId,
  context: Context,
): Promise<WorkerDocState | undefined> {
  const worker = await reader.snapshot(WorkerDoc, workerId, context);
  return worker === undefined ? undefined : { ...worker };
}

export async function readWorkers(
  reader: DocumentReader,
  context: Context,
  board?: ProjectBoardState,
): Promise<WorkerDocState[]> {
  const resolved = board ?? (await readBoard(reader, context));
  const order = resolved?.workerOrder;
  if (order === undefined || order.length === 0) return [];
  const workers = await Promise.all(order.map((workerId) => readWorker(reader, workerId, context)));
  return workers.filter((worker): worker is WorkerDocState => worker !== undefined);
}

export async function readTicket(
  reader: DocumentReader,
  ticketId: TicketId,
  context: Context,
): Promise<TicketDocState | undefined> {
  const ticket = await reader.snapshot(TicketDoc, ticketId, context);
  return ticket === undefined ? undefined : { ...ticket };
}

export async function readTickets(
  reader: DocumentReader,
  context: Context,
  board?: ProjectBoardState,
): Promise<TicketDocState[]> {
  const resolved = board ?? (await readBoard(reader, context));
  const order = resolved?.ticketOrder;
  if (order === undefined || order.length === 0) return [];
  const tickets = await Promise.all(order.map((ticketId) => readTicket(reader, ticketId, context)));
  return tickets.filter((ticket): ticket is TicketDocState => ticket !== undefined);
}

export async function readQuestion(
  reader: DocumentReader,
  questionId: QuestionId,
  context: Context,
): Promise<QuestionDocState | undefined> {
  const question = await reader.snapshot(QuestionDoc, questionId, context);
  return question === undefined ? undefined : { ...question };
}

export async function readQuestions(
  reader: DocumentReader,
  context: Context,
  board?: ProjectBoardState,
): Promise<QuestionDocState[]> {
  const resolved = board ?? (await readBoard(reader, context));
  const order = resolved?.questionOrder;
  if (order === undefined || order.length === 0) return [];
  const questions = await Promise.all(
    order.map((questionId) => readQuestion(reader, questionId, context)),
  );
  return questions.filter((question): question is QuestionDocState => question !== undefined);
}

export async function findWorkerByConversation(
  reader: DocumentReader,
  conversationId: ConversationId,
  context: Context,
): Promise<WorkerDocState | undefined> {
  const board = await readBoard(reader, context);
  if (board === undefined) return undefined;
  const convKey = String(conversationId);
  const indexedId =
    board.workerByConversation !== undefined && Object.hasOwn(board.workerByConversation, convKey)
      ? board.workerByConversation[convKey]
      : undefined;
  if (indexedId !== undefined) {
    const indexed = await readWorker(reader, indexedId, context);
    if (indexed !== undefined && indexed.conversationId === conversationId) return indexed;
  }
  const workers = await readWorkers(reader, context, board);
  return workers.find((worker) => worker.conversationId === conversationId);
}

export async function findWorkerByConversationInTx(
  tx: Tx,
  conversationId: ConversationId,
): Promise<WorkerDocState | undefined> {
  const board = await tx.doc(ProjectBoardDoc);
  const convKey = String(conversationId);
  const indexedId =
    board.workerByConversation !== undefined && Object.hasOwn(board.workerByConversation, convKey)
      ? board.workerByConversation[convKey]
      : undefined;
  if (indexedId !== undefined && board.workerOrder.includes(indexedId)) {
    const indexed = await tx.doc(WorkerDoc, indexedId, null);
    if (indexed.conversationId === conversationId) return { ...indexed };
  }
  for (const workerId of board.workerOrder) {
    const candidate = await tx.doc(WorkerDoc, workerId, null);
    if (candidate.conversationId === conversationId) {
      return { ...candidate };
    }
  }
  return undefined;
}
