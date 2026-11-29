import type { Context } from "@earendil-works/chord/context";
import type { JsonRepresentation } from "@earendil-works/chord/json";
import type { Usage } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  type Cursor,
  type DocumentReader,
  type EntryId,
  type Harness,
  LiveDoc,
  ReadOnlySession,
  type UsageState,
} from "@earendil-works/pi-durable";
import { type BackgroundTaskRecord, isTaskActiveStatus, listConversationTasks } from "@eevee/agent";
import { accumulateUsage, addUsage, MemoryMetaDoc } from "@eevee/memory";
import type { DailyUsageBucket as ProtocolDailyUsageBucket } from "@eevee/protocol";
import {
  CompactionUsageDoc,
  type DailyUsageBucketStats,
  DailyUsageDoc,
  type QuestionRecord,
  readBoard,
  readQuestions,
  readTickets,
  readWorkers,
  type TicketDocState,
  type TicketRecord,
  type TicketTodoStatus,
  type WorkerRecord,
} from "./docs.ts";
import { deriveWorkerStatus } from "./status.ts";

export type WorkerBoardItem = WorkerRecord & {
  readonly activeTaskCount: number;
  readonly tasks: readonly BackgroundTaskRecord[];
};

export type BoardView = {
  readonly workers: readonly WorkerBoardItem[];
  readonly tickets: readonly TicketRecord[];
  readonly questions: readonly QuestionRecord[];
};

export async function readBoardView(reader: DocumentReader, context: Context): Promise<BoardView> {
  const board = await readBoard(reader, context);
  const [rawWorkers, tickets, questions] = await Promise.all([
    readWorkers(reader, context, board),
    readTickets(reader, context, board),
    readQuestions(reader, context, board),
  ]);
  const pendingIds = new Set(board?.pendingStarts.map((start) => start.workerId) ?? []);
  const workers = await Promise.all(
    rawWorkers.map(async (worker): Promise<WorkerBoardItem> => {
      const [live, tasks] = await Promise.all([
        reader.snapshot(LiveDoc, worker.conversationId, context),
        listConversationTasks(reader, worker.conversationId, context),
      ]);
      const activeTaskCount = tasks.filter((task) => isTaskActiveStatus(task.status)).length;
      const status = deriveWorkerStatus({
        worker,
        pendingWorkerIds: pendingIds,
        hasActiveRun: live?.run !== undefined,
        hasRunningTasks: activeTaskCount > 0,
      });
      return { ...worker, status, activeTaskCount, tasks };
    }),
  );
  return { workers, tickets, questions };
}

export function formatTodoCheckbox(status: TicketTodoStatus): string {
  switch (status) {
    case "completed":
      return "[x]";
    case "in_progress":
      return "[~]";
    case "pending":
      return "[ ]";
  }
}

export function formatTicketMarkdown(ticket: TicketDocState): string {
  const headerLines = [
    `# Ticket ${ticket.id}: ${ticket.title}`,
    `Status: ${ticket.status}${ticket.workerId === undefined ? "" : ` (worker: ${ticket.workerId})`}`,
  ];
  if (ticket.note !== undefined && ticket.note.trim() !== "") {
    headerLines.push(`Note: ${ticket.note}`);
  }
  const sections: string[] = [headerLines.join("\n")];
  const body = ticket.body.trim();
  if (body !== "") {
    sections.push(body);
  }
  if (ticket.todos.length > 0) {
    const completed = ticket.todos.filter((t) => t.status === "completed").length;
    const todoLines = ticket.todos.map(
      (todo) => `- ${formatTodoCheckbox(todo.status)} ${todo.content} (${todo.status})`,
    );
    sections.push(`## TODOs (${completed}/${ticket.todos.length})\n${todoLines.join("\n")}`);
  } else {
    sections.push("## TODOs\n(none)");
  }
  return sections.join("\n\n");
}

export function formatWorkerBriefing(input: {
  readonly ticket: Pick<TicketDocState, "id" | "title" | "body" | "todos">;
  readonly prompt?: string;
}): string {
  const sections: string[] = [`# Ticket ${input.ticket.id}: ${input.ticket.title}`];
  const body = input.ticket.body.trim();
  if (body !== "") {
    sections.push(body);
  }
  if (input.ticket.todos.length > 0) {
    const todoLines = input.ticket.todos.map(
      (todo) => `- ${formatTodoCheckbox(todo.status)} ${todo.content}`,
    );
    sections.push(`## Initial TODOs\n${todoLines.join("\n")}`);
  }
  const prompt = input.prompt?.trim();
  if (prompt !== undefined && prompt !== "") {
    sections.push(
      body === "" && input.ticket.todos.length === 0 ? prompt : `## Dispatch Notes\n${prompt}`,
    );
  }
  return sections.join("\n\n");
}

export function formatBoardOverview(view: BoardView): string {
  const lines: string[] = [];
  const activeWorkers = view.workers.filter((worker) => worker.status !== "closed");
  const closedCount = view.workers.length - activeWorkers.length;

  if (activeWorkers.length === 0) {
    lines.push(
      closedCount === 0
        ? "Workers: none yet."
        : `Workers: no active workers (${closedCount} closed).`,
    );
  } else {
    const ticketById = new Map(view.tickets.map((ticket) => [ticket.id, ticket]));
    lines.push("Active workers:");
    for (const worker of activeWorkers) {
      const ticket = ticketById.get(worker.ticketId);
      let ticketText: string;
      if (ticket === undefined) {
        ticketText = `ticket ${worker.ticketId}`;
      } else {
        const completedTodos = ticket.todos.filter((t) => t.status === "completed").length;
        const todosSuffix =
          ticket.todos.length > 0 ? ` (${completedTodos}/${ticket.todos.length} todos)` : "";
        ticketText = `${ticket.id} "${ticket.title}"${todosSuffix}`;
      }
      const tasksText =
        worker.activeTaskCount === 0
          ? ""
          : `, ${worker.activeTaskCount} running background task(s)`;
      lines.push(`- ${worker.id} "${worker.name}" [${worker.status}] — ${ticketText}${tasksText}`);
    }
    if (closedCount > 0) lines.push(`(${closedCount} closed worker(s))`);
  }

  const draftTickets = view.tickets.filter((ticket) => ticket.status === "draft");
  if (draftTickets.length > 0) {
    lines.push("", "Draft tickets:");
    for (const ticket of draftTickets) {
      const completedTodos = ticket.todos.filter((t) => t.status === "completed").length;
      const todosSuffix =
        ticket.todos.length > 0 ? ` (${completedTodos}/${ticket.todos.length} todos)` : "";
      lines.push(`- ${ticket.id} "${ticket.title}"${todosSuffix}`);
    }
  }

  const pendingQuestions = view.questions.filter(
    (question) => question.answeredAt === undefined && question.withdrawnAt === undefined,
  );
  if (pendingQuestions.length > 0) {
    lines.push("", "Unanswered user questions:");
    for (const question of pendingQuestions) {
      const summary = question.items.map((item) => item.question).join("; ");
      lines.push(`- ${question.id}: ${summary}`);
    }
  }
  return lines.join("\n");
}

export { addUsage };

function mergeModelUsage(
  models: Record<string, JsonRepresentation<Usage>>,
  extra: Readonly<Record<string, JsonRepresentation<Usage>>>,
): void {
  for (const [modelKey, usage] of Object.entries(extra)) {
    accumulateUsage(models, modelKey, usage);
  }
}

export type DailyUsageBucket = Readonly<ProtocolDailyUsageBucket>;

const DAILY_ENTRY_PAGE_LIMIT = 500;

type ScannedUsageTurn = DailyUsageBucketStats & {
  readonly entryId: number;
  readonly date: string;
};

type ConversationUsageDelta = {
  readonly convKey: string;
  readonly maxEntryId: number;
  readonly items: readonly ScannedUsageTurn[];
};

function toUtcDateKey(timestampMs: number): string {
  const d = new Date(timestampMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function asNonNegNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function accumulateDailyBucket(
  buckets: Record<string, DailyUsageBucketStats>,
  date: string,
  stats: DailyUsageBucketStats,
): void {
  const existing = Object.hasOwn(buckets, date) ? buckets[date] : undefined;
  if (existing === undefined) {
    buckets[date] = {
      input: stats.input,
      output: stats.output,
      cacheRead: stats.cacheRead,
      cacheWrite: stats.cacheWrite,
      totalTokens: stats.totalTokens,
      cost: stats.cost,
      turns: stats.turns,
    };
    return;
  }
  existing.input += stats.input;
  existing.output += stats.output;
  existing.cacheRead += stats.cacheRead;
  existing.cacheWrite += stats.cacheWrite;
  existing.totalTokens += stats.totalTokens;
  existing.cost += stats.cost;
  existing.turns += stats.turns;
}

function formatDailyUsageBuckets(
  buckets: Readonly<Record<string, Readonly<DailyUsageBucketStats>>>,
): DailyUsageBucket[] {
  return Object.entries(buckets)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, stats]) => ({
      date,
      input: stats.input,
      output: stats.output,
      cacheRead: stats.cacheRead,
      cacheWrite: stats.cacheWrite,
      totalTokens: stats.totalTokens,
      cost: stats.cost,
      turns: stats.turns,
    }));
}

export async function projectDailyUsage(
  harness: Harness,
  routerConversationId: ConversationId,
  context: Context,
): Promise<DailyUsageBucket[]> {
  const [dailySnapshot, board] = await Promise.all([
    harness.snapshot(DailyUsageDoc, context),
    readBoard(harness, context),
  ]);
  const workers = await readWorkers(harness, context, board);
  const convIds = new Set<ConversationId>([routerConversationId]);
  for (const worker of workers) convIds.add(worker.conversationId);

  const initialCursors = dailySnapshot?.cursors ?? {};
  const scannedDeltas = await Promise.all(
    [...convIds].map(async (convId): Promise<ConversationUsageDelta | undefined> => {
      const conv = await harness.conversation(convId, context);
      if (!conv) return undefined;
      const convKey = String(convId);
      const lastCursor = Object.hasOwn(initialCursors, convKey)
        ? (initialCursors[convKey] ?? 0)
        : 0;
      const minEntryId = lastCursor > 0 ? ((lastCursor + 1) as EntryId) : undefined;
      let maxEntryId = lastCursor;
      const items: ScannedUsageTurn[] = [];
      let pageCursor: Cursor | undefined;
      do {
        const page = await conv.entries(
          { ...(minEntryId === undefined ? {} : { minEntryId }), order: "ascending" },
          DAILY_ENTRY_PAGE_LIMIT,
          pageCursor,
          context,
        );
        for (const entry of page.items) {
          if (entry.id <= lastCursor) continue;
          if (entry.id > maxEntryId) maxEntryId = entry.id;
          if (entry.kind !== "pi.assistant") continue;
          for (const msg of entry.model ?? []) {
            if (msg.role !== "assistant") continue;
            const ts = asNonNegNumber(msg.timestamp);
            if (ts <= 0) continue;
            const usage = msg.usage;
            if (!usage || typeof usage !== "object") continue;
            const input = asNonNegNumber(usage.input);
            const output = asNonNegNumber(usage.output);
            const cacheRead = asNonNegNumber(usage.cacheRead);
            const cacheWrite = asNonNegNumber(usage.cacheWrite);
            const totalTokens =
              asNonNegNumber(usage.totalTokens) || input + output + cacheRead + cacheWrite;
            const cost =
              usage.cost && typeof usage.cost === "object" ? asNonNegNumber(usage.cost.total) : 0;
            items.push({
              entryId: entry.id,
              date: toUtcDateKey(ts),
              input,
              output,
              cacheRead,
              cacheWrite,
              totalTokens,
              cost,
              turns: 1,
            });
          }
        }
        pageCursor = page.next;
      } while (pageCursor !== undefined);
      if (maxEntryId <= lastCursor) return undefined;
      return { convKey, maxEntryId, items };
    }),
  );

  const deltas = scannedDeltas.filter(
    (delta): delta is ConversationUsageDelta => delta !== undefined,
  );
  if (deltas.length === 0) {
    return formatDailyUsageBuckets(dailySnapshot?.buckets ?? {});
  }

  try {
    return await harness.commit(async (tx) => {
      const doc = await tx.doc(DailyUsageDoc);
      for (const delta of deltas) {
        const prevCursor = Object.hasOwn(doc.cursors, delta.convKey)
          ? (doc.cursors[delta.convKey] ?? 0)
          : 0;
        if (delta.maxEntryId <= prevCursor) continue;
        for (const item of delta.items) {
          if (item.entryId <= prevCursor) continue;
          accumulateDailyBucket(doc.buckets, item.date, item);
        }
        doc.cursors[delta.convKey] = delta.maxEntryId;
      }
      return formatDailyUsageBuckets(doc.buckets);
    }, context);
  } catch (error) {
    if (!(error instanceof ReadOnlySession)) throw error;
    const merged: Record<string, DailyUsageBucketStats> = {};
    for (const [date, stats] of Object.entries(dailySnapshot?.buckets ?? {})) {
      merged[date] = { ...stats };
    }
    for (const delta of deltas) {
      const prevCursor = Object.hasOwn(initialCursors, delta.convKey)
        ? (initialCursors[delta.convKey] ?? 0)
        : 0;
      for (const item of delta.items) {
        if (item.entryId <= prevCursor) continue;
        accumulateDailyBucket(merged, item.date, item);
      }
    }
    return formatDailyUsageBuckets(merged);
  }
}

export async function projectUsage(
  harness: Harness,
  routerConversationId: ConversationId,
  context: Context,
): Promise<UsageState> {
  const [total, memoryMeta, compactionUsage] = await Promise.all([
    harness.usage(context),
    harness.snapshot(MemoryMetaDoc, routerConversationId, context),
    harness.snapshot(CompactionUsageDoc, context),
  ]);
  const combined: UsageState = {
    models: structuredClone(total.models),
    tools: structuredClone(total.tools),
  };
  mergeModelUsage(combined.models, memoryMeta?.usage ?? {});
  mergeModelUsage(combined.models, compactionUsage?.models ?? {});
  return combined;
}
