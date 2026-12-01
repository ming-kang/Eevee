import type { Context } from "@earendil-works/chord/context";
import type { JsonRepresentation } from "@earendil-works/chord/json";
import type { Usage } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  type ConversationId,
  type Cursor,
  type DocumentReader,
  type EntryId,
  type Harness,
  LiveDoc,
  type LiveState,
  ReadOnlySession,
  ROOT_CONVERSATION_ID,
  type UsageState,
} from "@earendil-works/pi-durable";
import {
  isTaskActiveStatus,
  listConversationTasks,
  type ModelChoice,
  type TaskManager,
} from "@eevee/agent";
import { accumulateUsage, addUsage, MemoryMetaDoc } from "@eevee/memory";
import {
  deriveTicketDisplayStatus,
  type ProjectActivitySummary,
  type ProjectId,
  type ProjectState,
  type DailyUsageBucket as ProtocolDailyUsageBucket,
  type RouterActivity,
  type RouterSummary,
  type RunFailureSummary,
  type TicketActivity,
  type TicketId,
  type TicketView,
} from "@eevee/protocol";
import {
  CompactionUsageDoc,
  type DailyUsageBucketStats,
  DailyUsageDoc,
  type InboxItemDocState,
  readInboxItems,
  readProjectIndex,
  readTicket,
  readTickets,
  type TicketDocState,
  type TicketTodoStatus,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";

export const DELIBERATE_FAILURE_REASONS = new Set(["aborted", "reset"]);

function extractRunFailure(live: Readonly<LiveState> | undefined): RunFailureSummary | undefined {
  const failure = live?.runFailure;
  if (live?.run !== undefined || failure === undefined) return undefined;
  if (DELIBERATE_FAILURE_REASONS.has(failure.reason)) return undefined;
  return {
    reason: failure.reason,
    ...(failure.detail === undefined ? {} : { detail: failure.detail }),
  };
}

export function deriveRouterActivity(live: Readonly<LiveState> | undefined): RouterActivity {
  if (live?.run !== undefined) return "running";
  if (live?.runFailure !== undefined && !DELIBERATE_FAILURE_REASONS.has(live.runFailure.reason)) {
    return "failed";
  }
  return "idle";
}

export function deriveTicketActivity(input: {
  readonly ticket: Pick<TicketDocState, "id" | "status" | "execution">;
  readonly pendingStarts: ReadonlySet<TicketId> | readonly TicketId[];
  readonly live?: Readonly<LiveState>;
  readonly activeTaskCount: number;
}): TicketActivity | undefined {
  if (input.ticket.status !== "open") return undefined;
  const isPending = Array.isArray(input.pendingStarts)
    ? input.pendingStarts.includes(input.ticket.id)
    : (input.pendingStarts as ReadonlySet<TicketId>).has(input.ticket.id);
  if (isPending) return "queued";
  if (input.live?.run !== undefined || input.activeTaskCount > 0) return "running";
  if (
    input.live?.runFailure !== undefined &&
    !DELIBERATE_FAILURE_REASONS.has(input.live.runFailure.reason)
  ) {
    return "failed";
  }
  return "idle";
}

async function assembleTicketView(
  reader: DocumentReader,
  ticket: TicketDocState,
  pendingStarts: ReadonlySet<TicketId>,
  pendingInboxCount: number,
  context: Context,
  taskManager?: TaskManager,
): Promise<TicketView> {
  const conversationId = ticket.execution?.conversationId as ConversationId | undefined;
  const [live, rawTasks] =
    conversationId === undefined
      ? [undefined, []]
      : await Promise.all([
          reader.snapshot(LiveDoc, conversationId, context),
          listConversationTasks(reader, conversationId, context),
        ]);
  const tasks =
    conversationId === undefined || taskManager === undefined
      ? rawTasks
      : rawTasks.map((task) => taskManager.overlayLastOutputAt(conversationId, task));
  const activeTaskCount = tasks.filter((task) => isTaskActiveStatus(task.status)).length;
  const activity = deriveTicketActivity({ ticket, pendingStarts, live, activeTaskCount });
  const displayStatus = deriveTicketDisplayStatus(ticket.status, pendingInboxCount);
  const runFailure = activity === "failed" ? extractRunFailure(live) : undefined;
  return {
    ticket,
    displayStatus,
    ...(activity === undefined ? {} : { activity }),
    activeTaskCount,
    tasks: [...tasks],
    pendingInboxCount,
    ...(runFailure === undefined ? {} : { runFailure }),
  };
}

export async function readTicketView(
  reader: DocumentReader,
  ticketId: TicketId,
  context: Context,
  taskManager?: TaskManager,
): Promise<TicketView> {
  const [index, ticket] = await Promise.all([
    readProjectIndex(reader, context),
    readTicket(reader, ticketId, context),
  ]);
  if (ticket === undefined) {
    throw new ProjectError("ticket_not_found", `Unknown ticket ${ticketId}`);
  }
  const inboxItems = await readInboxItems(reader, context, index);
  const pendingStarts = new Set(index?.pendingStarts ?? []);
  const pendingInboxCount = inboxItems.filter(
    (item) => item.status === "pending" && item.ticketId === ticket.id,
  ).length;
  return assembleTicketView(reader, ticket, pendingStarts, pendingInboxCount, context, taskManager);
}

export async function readRouterSummary(
  reader: DocumentReader,
  context: Context,
): Promise<RouterSummary> {
  const [live, agentState] = await Promise.all([
    reader.snapshot(LiveDoc, ROOT_CONVERSATION_ID, context),
    reader.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context),
  ]);
  const activity = deriveRouterActivity(live);
  const runFailure = activity === "failed" ? extractRunFailure(live) : undefined;
  const model: ModelChoice | undefined =
    agentState?.model === undefined
      ? undefined
      : {
          provider: agentState.model.provider,
          modelId: agentState.model.modelId,
          ...(agentState.thinkingLevel === undefined
            ? {}
            : { thinkingLevel: agentState.thinkingLevel }),
        };
  return {
    activity,
    ...(model === undefined ? {} : { model }),
    ...(runFailure === undefined ? {} : { runFailure }),
  };
}

export async function readProjectState(
  reader: DocumentReader,
  projectId: ProjectId,
  version: number,
  context: Context,
  taskManager?: TaskManager,
): Promise<ProjectState> {
  const [index, router] = await Promise.all([
    readProjectIndex(reader, context),
    readRouterSummary(reader, context),
  ]);
  const [rawTickets, inbox] = await Promise.all([
    readTickets(reader, context, index),
    readInboxItems(reader, context, index),
  ]);
  const pendingStarts = new Set(index?.pendingStarts ?? []);
  const pendingByTicket = new Map<TicketId, number>();
  for (const item of inbox) {
    if (item.status === "pending" && item.ticketId !== undefined) {
      pendingByTicket.set(item.ticketId, (pendingByTicket.get(item.ticketId) ?? 0) + 1);
    }
  }
  const tickets = await Promise.all(
    rawTickets.map((ticket) =>
      assembleTicketView(
        reader,
        ticket,
        pendingStarts,
        pendingByTicket.get(ticket.id) ?? 0,
        context,
        taskManager,
      ),
    ),
  );
  return {
    projectId,
    version,
    router,
    tickets,
    inbox,
  };
}

export function deriveProjectActivitySummary(state: ProjectState): ProjectActivitySummary {
  let activeTicketCount = 0;
  let runningTicketCount = 0;
  let failedCount = state.router.activity === "failed" ? 1 : 0;
  for (const view of state.tickets) {
    if (view.ticket.status !== "open") continue;
    activeTicketCount += 1;
    if (view.activity === "running") runningTicketCount += 1;
    if (view.activity === "failed") failedCount += 1;
  }
  let pendingInboxCount = 0;
  for (const item of state.inbox) {
    if (item.status === "pending") pendingInboxCount += 1;
  }
  return {
    projectId: state.projectId,
    routerActivity: state.router.activity,
    activeTicketCount,
    runningTicketCount,
    pendingInboxCount,
    failedCount,
  };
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
    `Status: ${ticket.status} (revision ${ticket.revision})`,
  ];
  if (ticket.sourceTicketId !== undefined) {
    headerLines.push(`Forked from: ${ticket.sourceTicketId}`);
  }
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
      (todo) =>
        `- ${formatTodoCheckbox(todo.status)} \`${todo.id}\` ${todo.content} (${todo.status})`,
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
      (todo) => `- ${formatTodoCheckbox(todo.status)} \`${todo.id}\` ${todo.content}`,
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

function summarizeInboxItem(item: InboxItemDocState): string {
  const ticketSuffix = item.ticketId === undefined ? "" : ` (${item.ticketId})`;
  if (item.payload.kind === "question") {
    const summary = item.payload.items.map((q) => q.question).join("; ");
    return `- ${item.id} [question]${ticketSuffix}: ${summary}`;
  }
  if (item.payload.kind === "review") {
    return `- ${item.id} [review]${ticketSuffix}: ${item.payload.summary}`;
  }
  return `- ${item.id} [failure]${ticketSuffix}: ${item.payload.message}`;
}

export function formatProjectOverview(state: ProjectState): string {
  const lines: string[] = [];
  const openTickets = state.tickets.filter((view) => view.ticket.status === "open");
  const draftTickets = state.tickets.filter((view) => view.ticket.status === "draft");
  const closedCount = state.tickets.length - openTickets.length - draftTickets.length;

  if (openTickets.length === 0) {
    lines.push(
      closedCount === 0 ? "Open tickets: none." : `Open tickets: none (${closedCount} closed).`,
    );
  } else {
    lines.push("Open tickets:");
    for (const view of openTickets) {
      const { ticket } = view;
      const completed = ticket.todos.filter((t) => t.status === "completed").length;
      const todosSuffix =
        ticket.todos.length > 0 ? ` (${completed}/${ticket.todos.length} todos)` : "";
      const activitySuffix = view.activity === undefined ? "" : `/${view.activity}`;
      const details: string[] = [];
      if (view.activeTaskCount > 0) {
        details.push(`${view.activeTaskCount} running background task(s)`);
      }
      if (view.pendingInboxCount > 0) {
        details.push(`${view.pendingInboxCount} pending inbox item(s)`);
      }
      if (view.runFailure !== undefined) {
        details.push(`failed: ${view.runFailure.reason}`);
      }
      const detailText = details.length === 0 ? "" : ` — ${details.join(", ")}`;
      lines.push(
        `- ${ticket.id} "${ticket.title}" [${view.displayStatus}${activitySuffix}]${todosSuffix}${detailText}`,
      );
    }
    if (closedCount > 0) lines.push(`(${closedCount} closed ticket(s))`);
  }

  if (draftTickets.length > 0) {
    lines.push("", "Draft tickets:");
    for (const view of draftTickets) {
      const { ticket } = view;
      const completed = ticket.todos.filter((t) => t.status === "completed").length;
      const todosSuffix =
        ticket.todos.length > 0 ? ` (${completed}/${ticket.todos.length} todos)` : "";
      lines.push(`- ${ticket.id} "${ticket.title}"${todosSuffix}`);
    }
  }

  const pendingInbox = state.inbox.filter((item) => item.status === "pending");
  if (pendingInbox.length > 0) {
    lines.push("", "Pending inbox items:");
    for (const item of pendingInbox) {
      lines.push(summarizeInboxItem(item));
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
  const [dailySnapshot, index] = await Promise.all([
    harness.snapshot(DailyUsageDoc, context),
    readProjectIndex(harness, context),
  ]);
  const tickets = await readTickets(harness, context, index);
  const convIds = new Set<ConversationId>([routerConversationId]);
  for (const ticket of tickets) {
    if (ticket.execution !== undefined) {
      convIds.add(ticket.execution.conversationId as ConversationId);
    }
  }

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
