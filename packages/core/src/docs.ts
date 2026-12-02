import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonRepresentation } from "@earendil-works/chord/json";
import type { Usage } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  type DocumentReader,
  defineDoc,
  defineDocFamily,
  type Tx,
} from "@earendil-works/pi-durable";
import type {
  CreateTicketTodoItem,
  EntryRef,
  InboxId,
  InboxItem,
  InboxKind,
  InboxPayload,
  InboxStatus,
  ProjectId,
  QuestionItem,
  TicketAction,
  TicketActivity,
  TicketDisplayStatus,
  TicketExecution,
  TicketId,
  TicketRecord,
  TicketStatus,
  TicketTodoItem,
  TicketTodoOp,
  TicketTodoStatus,
  TodoId,
} from "@eevee/protocol";
import { ProjectError } from "./errors.ts";

export const NOTICE_ENTRY_KIND = "eevee.notice";

export type {
  CreateTicketTodoItem,
  EntryRef,
  InboxId,
  InboxItem,
  InboxKind,
  InboxPayload,
  InboxStatus,
  ProjectId,
  QuestionItem,
  TicketAction,
  TicketActivity,
  TicketDisplayStatus,
  TicketExecution,
  TicketId,
  TicketRecord,
  TicketStatus,
  TicketTodoItem,
  TicketTodoOp,
  TicketTodoStatus,
  TodoId,
};

export type ProjectIndexState = {
  ticketOrder: TicketId[];
  inboxOrder: InboxId[];
  ticketByConversation: Record<string, TicketId>;
  pendingStarts: TicketId[];
  nextInboxSeq: number;
};

export type TicketDocState = TicketRecord;
export type InboxItemDocState = InboxItem;

export const ProjectIndexDoc = defineDoc<ProjectIndexState>({
  kind: "eevee.project-index",
  version: 1,
  scope: "session",
  initial: () => ({
    ticketOrder: [],
    inboxOrder: [],
    ticketByConversation: {},
    pendingStarts: [],
    nextInboxSeq: 1,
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
    revision: 1,
    createdAt: 0,
    updatedAt: 0,
  }),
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

export function generateTicketId(existingIds?: ReadonlySet<string> | readonly string[]): TicketId {
  const existing = toIdSet(existingIds);
  for (;;) {
    const candidate = `ticket-${randomBase36Suffix()}` as TicketId;
    if (existing === undefined || !existing.has(candidate)) return candidate;
  }
}

export function generateTodoId(existingIds?: ReadonlySet<string> | readonly string[]): TodoId {
  const existing = toIdSet(existingIds);
  for (;;) {
    const candidate = `todo-${randomBase36Suffix()}` as TodoId;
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

export function resolveTicketId<T extends TicketId | { readonly id: TicketId }>(
  items: readonly T[],
  rawId: string,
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

  const prefixMatches = items.filter((item) => {
    const idLower = idOf(item).toLowerCase();
    if (idLower.startsWith(lower)) return true;
    if (idLower.startsWith("ticket-")) {
      return idLower.slice("ticket-".length).startsWith(lower);
    }
    return false;
  });
  if (prefixMatches.length === 1 && prefixMatches[0] !== undefined) {
    return { kind: "match", item: prefixMatches[0] };
  }
  if (prefixMatches.length > 1) {
    return { kind: "ambiguous", matches: prefixMatches };
  }

  const suffixMatches = items.filter((item) => idOf(item).toLowerCase().endsWith(lower));
  if (suffixMatches.length === 1 && suffixMatches[0] !== undefined) {
    return { kind: "match", item: suffixMatches[0] };
  }
  if (suffixMatches.length > 1) {
    return { kind: "ambiguous", matches: suffixMatches };
  }

  return { kind: "not_found" };
}

export function cloneTicketDoc(ticket: Readonly<TicketDocState>): TicketRecord {
  return {
    id: ticket.id,
    title: ticket.title,
    body: ticket.body,
    todos: ticket.todos.map((item) => ({
      id: item.id,
      content: item.content,
      status: item.status,
    })),
    status: ticket.status,
    revision: ticket.revision,
    ...(ticket.note === undefined ? {} : { note: ticket.note }),
    ...(ticket.sourceTicketId === undefined ? {} : { sourceTicketId: ticket.sourceTicketId }),
    ...(ticket.execution === undefined
      ? {}
      : {
          execution: {
            conversationId: ticket.execution.conversationId,
            cwd: ticket.execution.cwd,
            ...(ticket.execution.profile === undefined
              ? {}
              : { profile: ticket.execution.profile }),
            ...(ticket.execution.model === undefined
              ? {}
              : {
                  model: {
                    provider: ticket.execution.model.provider,
                    modelId: ticket.execution.model.modelId,
                    ...(ticket.execution.model.thinkingLevel === undefined
                      ? {}
                      : { thinkingLevel: ticket.execution.model.thinkingLevel }),
                  },
                }),
            epoch: ticket.execution.epoch,
            ...(ticket.execution.reportedFailure === undefined
              ? {}
              : { reportedFailure: ticket.execution.reportedFailure }),
            ...(ticket.execution.closedAt === undefined
              ? {}
              : { closedAt: ticket.execution.closedAt }),
          },
        }),
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    ...(ticket.closedAt === undefined ? {} : { closedAt: ticket.closedAt }),
  };
}

export function cloneInboxItemDoc(item: Readonly<InboxItemDocState>): InboxItem {
  let payload: InboxPayload;
  if (item.payload.kind === "question") {
    payload = {
      kind: "question",
      items: item.payload.items.map((q) => ({
        question: q.question,
        ...(q.options === undefined ? {} : { options: [...q.options] }),
        ...(q.recommended === undefined ? {} : { recommended: q.recommended }),
      })),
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
    ticketOrder: [...index.ticketOrder],
    inboxOrder: [...index.inboxOrder],
    ticketByConversation: { ...index.ticketByConversation },
    pendingStarts: [...index.pendingStarts],
    nextInboxSeq: index.nextInboxSeq,
  };
}

export async function readTicket(
  reader: DocumentReader,
  ticketId: TicketId,
  context: Context,
): Promise<TicketDocState | undefined> {
  const ticket = await reader.snapshot(TicketDoc, ticketId, context);
  return ticket === undefined ? undefined : cloneTicketDoc(ticket);
}

export async function resolveTicketDoc(
  reader: DocumentReader,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketDocState> {
  const direct = await readTicket(reader, rawTicketId as TicketId, context);
  if (direct !== undefined && direct.createdAt > 0) return direct;
  const index = await readProjectIndex(reader, context);
  if (index !== undefined) {
    const res = resolveTicketId(index.ticketOrder, rawTicketId);
    if (res.kind === "ambiguous") {
      throw new ProjectError(
        "ticket_ambiguous",
        `Ambiguous ticket id "${rawTicketId}"; matches: ${res.matches.join(", ")}.`,
      );
    }
    if (res.kind === "match") {
      const matched = await readTicket(reader, res.item, context);
      if (matched !== undefined) return matched;
    }
  }
  throw new ProjectError("ticket_not_found", `Unknown ticket ${rawTicketId}`);
}

export async function readTickets(
  reader: DocumentReader,
  context: Context,
  index?: ProjectIndexState,
): Promise<TicketDocState[]> {
  const resolved = index ?? (await readProjectIndex(reader, context));
  const order = resolved?.ticketOrder;
  if (order === undefined || order.length === 0) return [];
  const tickets = await Promise.all(order.map((ticketId) => readTicket(reader, ticketId, context)));
  return tickets.filter((ticket): ticket is TicketDocState => ticket !== undefined);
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

export async function findTicketByConversation(
  reader: DocumentReader,
  conversationId: ConversationId,
  context: Context,
): Promise<TicketDocState | undefined> {
  const index = await readProjectIndex(reader, context);
  if (index === undefined) return undefined;
  const convKey = String(conversationId);
  const indexedId = Object.hasOwn(index.ticketByConversation, convKey)
    ? index.ticketByConversation[convKey]
    : undefined;
  if (indexedId !== undefined) {
    const indexed = await readTicket(reader, indexedId, context);
    if (indexed !== undefined && indexed.execution?.conversationId === conversationId) {
      return indexed;
    }
  }
  const tickets = await readTickets(reader, context, index);
  return tickets.find((ticket) => ticket.execution?.conversationId === conversationId);
}

export async function findTicketByConversationInTx(
  tx: Tx,
  conversationId: ConversationId,
): Promise<TicketDocState | undefined> {
  const index = await tx.doc(ProjectIndexDoc);
  const convKey = String(conversationId);
  const indexedId = Object.hasOwn(index.ticketByConversation, convKey)
    ? index.ticketByConversation[convKey]
    : undefined;
  if (indexedId !== undefined && index.ticketOrder.includes(indexedId)) {
    const indexed = await tx.doc(TicketDoc, indexedId, null);
    if (indexed.execution?.conversationId === conversationId) return cloneTicketDoc(indexed);
  }
  for (const ticketId of index.ticketOrder) {
    const candidate = await tx.doc(TicketDoc, ticketId, null);
    if (candidate.execution?.conversationId === conversationId) {
      return cloneTicketDoc(candidate);
    }
  }
  return undefined;
}
