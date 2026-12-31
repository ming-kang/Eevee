import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  type Harness,
  InboxDoc,
  ROOT_CONVERSATION_ID,
  type Storage,
  type TaskId,
  ToolResultEntry,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  type AgentRef,
  extractContentText,
  MAX_WORKER_MESSAGES,
  type NoticeData,
  parseWithSchema,
  type WorkerMessageRow,
  type WorkerMessagesPage,
  type WorkerMessagesQuery,
  WorkerMessagesQuerySchema,
} from "@eevee/protocol";
import { NoticeEntry, RouterMessageEntry } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { messagePreview, queuedWorkerMessage } from "./ticket-messages.ts";

type WorkerRef = Extract<AgentRef, { kind: "worker" }>;
type MessageIndex = {
  through: number;
  rows: WorkerMessageRow[];
  reports: Set<TaskId>;
  pending: Promise<void>;
};

export async function reportBody(tx: Tx, ref: WorkerRef, taskId: TaskId) {
  const requestId = `eevee.ticket.message:${taskId}`;
  const submission = await tx.submissionByRequest(ROOT_CONVERSATION_ID, requestId);
  if (submission?.type !== "input") return;
  let data: NoticeData | undefined;
  if (submission.entry) {
    const notice = await tx.entry(submission.entry);
    if (!NoticeEntry.is(notice) || notice.conversationId !== ROOT_CONVERSATION_ID) return;
    data = notice.data;
  } else if (submission.status === "queued") {
    const inbox = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
    const item = inbox.items.find((item) => item.id === submission.id);
    if (item) data = queuedWorkerMessage(item);
  }
  if (
    data?.type === "ticket_message" &&
    data.ticketId === ref.ticketId &&
    data.workerId === ref.workerId
  )
    return data.body.trim();
}

export function workerMessageText(entry: EntryRecord) {
  if (RouterMessageEntry.is(entry)) return entry.data.text.trim();
  const message = entry.model?.[0];
  if (
    AssistantEntry.is(entry) &&
    message?.role === "assistant" &&
    !message.errorMessage &&
    message.stopReason !== "error" &&
    message.stopReason !== "aborted"
  )
    return extractContentText(message.content).trim();
}

export function reportTask(entry: EntryRecord) {
  const message = entry.model?.[0];
  if (
    ToolResultEntry.is(entry) &&
    message?.role === "toolResult" &&
    message.toolName === "message_router"
  )
    return entry.byTaskId;
}

async function extend(
  index: MessageIndex,
  entries: readonly EntryRecord[],
  conversationId: ConversationId,
  report: (taskId: TaskId) => Promise<string | undefined>,
  signal?: AbortSignal,
) {
  const rows: WorkerMessageRow[] = [];
  const reports = new Set<TaskId>();
  for (const entry of entries) {
    if (entry.conversationId !== conversationId) continue;
    const task = reportTask(entry);
    if (task && (reports.has(task) || index.reports.has(task))) continue;
    const text = task ? await report(task) : workerMessageText(entry);
    signal?.throwIfAborted();
    if (!text) continue;
    if (task) reports.add(task);
    const at = entry.model?.[0]?.timestamp;
    rows.push({
      index: index.rows.length + rows.length,
      entryId: entry.id,
      kind: task ? "report" : RouterMessageEntry.is(entry) ? "instruction" : "text",
      preview: messagePreview(text),
      ...(at !== undefined && { at }),
    });
  }
  index.rows.push(...rows);
  for (const task of reports) index.reports.add(task);
  index.through = entries.at(-1)?.id ?? index.through;
}

function position(rows: WorkerMessageRow[], { index, entryId }: WorkerMessagesQuery) {
  if (!rows.length) return null;
  if (entryId === undefined) return Math.min(index ?? rows.length - 1, rows.length - 1);
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const row = rows[mid];
    if (row && row.entryId <= entryId) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, lo - 1);
}

function selectPage(
  conversationId: ConversationId,
  index: MessageIndex,
  query: WorkerMessagesQuery,
): WorkerMessagesPage {
  const focus = position(index.rows, query);
  const total = index.rows.length;
  const limit = query.limit ?? MAX_WORKER_MESSAGES;
  const start = Math.max(0, Math.min(total - limit, (focus ?? 0) - Math.floor(limit / 2)));
  return {
    conversationId,
    through: index.through,
    total,
    firstEntryId: index.rows[0]?.entryId ?? null,
    focus,
    rows: index.rows.slice(start, start + limit).map((row) => ({ ...row })),
  };
}

export function workerMessages(
  harness: Harness,
  storage: Storage,
  parent: Context,
  resolve: (tx: Tx, ref: WorkerRef) => Promise<ConversationId>,
) {
  const cache = new Map<ConversationId, MessageIndex>();
  return async (
    ref: WorkerRef,
    input: WorkerMessagesQuery = {},
    signal?: AbortSignal,
  ): Promise<WorkerMessagesPage> => {
    const query = parseWithSchema(WorkerMessagesQuerySchema, input, "WorkerMessagesQuery");
    const { limit, entryId, includeBody } = query;
    if (query.index !== undefined && entryId !== undefined)
      throw new ProjectError("invalid_request", "Use only one of index or entryId.");
    if (includeBody && (!entryId || limit !== 1))
      throw new ProjectError("invalid_request", "A report body requires entryId and limit=1.");
    signal?.throwIfAborted();
    const context = signal ? withAbortSignal(signal, parent) : parent;
    const { conversationId, latest } = await harness.commit(async (tx) => {
      const conversationId = await resolve(tx, ref);
      return { conversationId, latest: await tx.latestEntryId(conversationId) };
    }, context);
    const report = (taskId: TaskId) => harness.commit((tx) => reportBody(tx, ref, taskId), context);
    const index: MessageIndex = cache.get(conversationId) ?? {
      through: 0,
      rows: [],
      reports: new Set(),
      pending: Promise.resolve(),
    };
    cache.delete(conversationId);
    cache.set(conversationId, index);
    if (cache.size > 8) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    const sync = index.pending.then(async () => {
      signal?.throwIfAborted();
      while (latest && index.through < latest) {
        const page = await storage.scanEntries(
          {
            conversationId,
            order: "ascending",
            minEntryId: (index.through + 1) as EntryId,
            maxEntryId: latest,
          },
          128,
          undefined,
          context,
        );
        signal?.throwIfAborted();
        if (!page.items.length) break;
        await extend(index, page.items, conversationId, report, signal);
      }
    });
    index.pending = sync.catch(() => {});
    await sync;
    const page = selectPage(conversationId, index, query);
    const row = page.rows[0];
    if (includeBody && row?.kind === "report" && row.entryId === entryId) {
      const entry = await storage.entry(conversationId, entryId as EntryId, context);
      const task = entry && reportTask(entry.entry);
      const body = task && (await report(task));
      if (body) row.body = body;
    }
    signal?.throwIfAborted();
    return page;
  };
}
