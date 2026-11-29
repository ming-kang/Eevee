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

export const NOTICE_ENTRY_KIND = "eevee.notice";

export type WorkerId = `worker-${string}`;
export type TicketId = `ticket-${string}`;
export type QuestionId = `q${number}`;

export type WorkerStatus = "queued" | "running" | "idle" | "closed";
export type TicketStatus = "draft" | "open" | "done" | "cancelled";
export type TicketTodoStatus = "pending" | "in_progress" | "completed";

export type TicketTodoItem = {
  readonly content: string;
  readonly status: TicketTodoStatus;
};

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

export type TicketDocState = {
  id: TicketId;
  title: string;
  body: string;
  todos: TicketTodoItem[];
  status: TicketStatus;
  workerId?: WorkerId;
  note?: string;
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
};

export type QuestionItem = {
  readonly question: string;
  readonly options?: string[];
  readonly recommended?: string;
};

export type QuestionDocState = {
  id: QuestionId;
  items: QuestionItem[];
  answers?: string[];
  askedAt: number;
  answeredAt?: number;
  withdrawnAt?: number;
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

export function generateWorkerId(existingIds?: ReadonlySet<string> | readonly string[]): WorkerId {
  const existing =
    existingIds === undefined
      ? undefined
      : "has" in existingIds
        ? existingIds
        : new Set(existingIds);
  for (;;) {
    const candidate = `worker-${randomBase36Suffix()}` as WorkerId;
    if (existing === undefined || !existing.has(candidate)) return candidate;
  }
}

export function generateTicketId(existingIds?: ReadonlySet<string> | readonly string[]): TicketId {
  const existing =
    existingIds === undefined
      ? undefined
      : "has" in existingIds
        ? existingIds
        : new Set(existingIds);
  for (;;) {
    const candidate = `ticket-${randomBase36Suffix()}` as TicketId;
    if (existing === undefined || !existing.has(candidate)) return candidate;
  }
}

export type IdResolution<T> =
  | { readonly kind: "match"; readonly item: T }
  | { readonly kind: "ambiguous"; readonly matches: readonly T[] }
  | { readonly kind: "not_found" };

function idOf<T extends string | { readonly id: string }>(item: T): string {
  return typeof item === "string" ? item : item.id;
}

function resolvePrefixedId<T extends string | { readonly id: string }>(
  items: readonly T[],
  rawId: string,
  prefix: string,
): IdResolution<T> {
  const needle = rawId.trim().replace(/^@/, "");
  if (needle === "") return { kind: "not_found" };

  const exact = items.find((item) => idOf(item) === needle);
  if (exact !== undefined) return { kind: "match", item: exact };

  const lower = needle.toLowerCase();
  const exactInsensitive = items.filter((item) => idOf(item).toLowerCase() === lower);
  if (exactInsensitive.length === 1 && exactInsensitive[0] !== undefined) {
    return { kind: "match", item: exactInsensitive[0] };
  }

  const matches = items.filter((item) => {
    const idLower = idOf(item).toLowerCase();
    if (idLower.startsWith(lower)) return true;
    if (idLower.startsWith(prefix)) {
      return idLower.slice(prefix.length).startsWith(lower);
    }
    return false;
  });

  if (matches.length === 1 && matches[0] !== undefined) {
    return { kind: "match", item: matches[0] };
  }
  if (matches.length > 1) {
    return { kind: "ambiguous", matches };
  }
  return { kind: "not_found" };
}

export function resolveWorkerId<T extends WorkerId | { readonly id: WorkerId }>(
  items: readonly T[],
  rawId: string,
): IdResolution<T> {
  return resolvePrefixedId(items, rawId, "worker-");
}

export function resolveTicketId<T extends TicketId | { readonly id: TicketId }>(
  items: readonly T[],
  rawId: string,
): IdResolution<T> {
  return resolvePrefixedId(items, rawId, "ticket-");
}

export type WorkerOrTicketResolution =
  | {
      readonly kind: "match";
      readonly worker: WorkerDocState;
      readonly ticket?: TicketDocState;
    }
  | {
      readonly kind: "no_worker";
      readonly ticket: TicketDocState;
      readonly message: string;
    }
  | {
      readonly kind: "ambiguous";
      readonly message: string;
    }
  | {
      readonly kind: "not_found";
      readonly message: string;
    };

export function resolveWorkerOrTicketTarget(
  workers: readonly WorkerDocState[],
  tickets: readonly TicketDocState[],
  rawTarget: string,
): WorkerOrTicketResolution {
  const needle = rawTarget.trim().replace(/^@/, "");
  if (needle === "") {
    return { kind: "not_found", message: `Unknown worker or ticket "${rawTarget}".` };
  }
  const lower = needle.toLowerCase();

  const resolveFromTicket = (ticket: TicketDocState): WorkerOrTicketResolution => {
    if (ticket.workerId === undefined) {
      return {
        kind: "no_worker",
        ticket,
        message: `Ticket ${ticket.id} is a draft and has no assigned Worker yet.`,
      };
    }
    const worker = workers.find((candidate) => candidate.id === ticket.workerId);
    if (worker === undefined) {
      return {
        kind: "not_found",
        message: `Worker ${ticket.workerId} for ticket ${ticket.id} was not found.`,
      };
    }
    return { kind: "match", worker, ticket };
  };

  if (lower.startsWith("ticket-")) {
    const ticketRes = resolveTicketId(tickets, needle);
    if (ticketRes.kind === "not_found") {
      return { kind: "not_found", message: `Unknown ticket ${rawTarget}.` };
    }
    if (ticketRes.kind === "ambiguous") {
      return {
        kind: "ambiguous",
        message: `Ambiguous ticket id "${rawTarget}"; matches: ${ticketRes.matches.map((t) => t.id).join(", ")}.`,
      };
    }
    return resolveFromTicket(ticketRes.item);
  }

  if (lower.startsWith("worker-")) {
    const workerRes = resolveWorkerId(workers, needle);
    if (workerRes.kind === "not_found") {
      return { kind: "not_found", message: `Unknown worker ${rawTarget}.` };
    }
    if (workerRes.kind === "ambiguous") {
      return {
        kind: "ambiguous",
        message: `Ambiguous worker id "${rawTarget}"; matches: ${workerRes.matches.map((w) => w.id).join(", ")}.`,
      };
    }
    const ticket = tickets.find((candidate) => candidate.id === workerRes.item.ticketId);
    return {
      kind: "match",
      worker: workerRes.item,
      ...(ticket === undefined ? {} : { ticket }),
    };
  }

  const workerRes = resolveWorkerId(workers, needle);
  if (workerRes.kind === "match") {
    const ticket = tickets.find((candidate) => candidate.id === workerRes.item.ticketId);
    return {
      kind: "match",
      worker: workerRes.item,
      ...(ticket === undefined ? {} : { ticket }),
    };
  }
  if (workerRes.kind === "ambiguous") {
    return {
      kind: "ambiguous",
      message: `Ambiguous worker id "${rawTarget}"; matches: ${workerRes.matches.map((w) => w.id).join(", ")}.`,
    };
  }

  const ticketRes = resolveTicketId(tickets, needle);
  if (ticketRes.kind === "match") {
    return resolveFromTicket(ticketRes.item);
  }
  if (ticketRes.kind === "ambiguous") {
    return {
      kind: "ambiguous",
      message: `Ambiguous ticket id "${rawTarget}"; matches: ${ticketRes.matches.map((t) => t.id).join(", ")}.`,
    };
  }

  return { kind: "not_found", message: `Unknown worker ${rawTarget}.` };
}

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
  const workers = await readWorkers(reader, context);
  return workers.find((worker) => worker.conversationId === conversationId);
}

export async function findWorkerByConversationInTx(
  tx: Tx,
  conversationId: ConversationId,
): Promise<WorkerDocState | undefined> {
  const board = await tx.doc(ProjectBoardDoc);
  for (const workerId of board.workerOrder) {
    const candidate = await tx.doc(WorkerDoc, workerId, null);
    if (candidate.conversationId === conversationId) {
      return { ...candidate };
    }
  }
  return undefined;
}
