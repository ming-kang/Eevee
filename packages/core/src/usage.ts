import type { Context } from "@earendil-works/chord/context";
import { copyJson, type JsonRepresentation } from "@earendil-works/chord/json";
import type { Usage } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  type Cursor,
  type DocumentReader,
  type EntryId,
  type Harness,
  ReadOnlySession,
  UsageDoc,
  type UsageState,
} from "@earendil-works/pi-durable";
import type {
  ProjectUsageRoles,
  DailyUsageBucket as ProtocolDailyUsageBucket,
} from "@eevee/protocol";
import {
  CompactionUsageDoc,
  type DailyUsageBucketStats,
  DailyUsageDoc,
  type DailyUsageState,
  MemorySummariesDoc,
} from "./docs.ts";
import { listStoredTickets } from "./ticket-ops.ts";

export type DailyUsageBucket = Readonly<ProtocolDailyUsageBucket>;

export type ScannedUsageTurn = DailyUsageBucketStats & {
  readonly entryId: number;
  readonly date: string;
};

export type ConversationUsageDelta = {
  readonly convKey: string;
  readonly maxEntryId: number;
  readonly items: readonly ScannedUsageTurn[];
};

export type DailyUsageScan = {
  readonly snapshot: Readonly<DailyUsageState> | undefined;
  readonly deltas: readonly ConversationUsageDelta[];
};

export type DailyUsageReader = DocumentReader & Pick<Harness, "conversation">;
export type DailyUsageWriter = Pick<Harness, "commit">;

const DAILY_ENTRY_PAGE_LIMIT = 500;

function addUsage(
  total: JsonRepresentation<Usage>,
  usage: Usage | JsonRepresentation<Usage>,
): void {
  total.input += usage.input;
  total.output += usage.output;
  total.cacheRead += usage.cacheRead;
  total.cacheWrite += usage.cacheWrite;
  total.totalTokens += usage.totalTokens;
  if (usage.cacheWrite1h !== undefined) {
    total.cacheWrite1h = (total.cacheWrite1h ?? 0) + usage.cacheWrite1h;
  }
  if (usage.reasoning !== undefined) {
    total.reasoning = (total.reasoning ?? 0) + usage.reasoning;
  }
  if (usage.imageOutput !== undefined) {
    total.imageOutput = (total.imageOutput ?? 0) + usage.imageOutput;
  }
  total.cost.input += usage.cost.input;
  total.cost.output += usage.cost.output;
  total.cost.cacheRead += usage.cost.cacheRead;
  total.cost.cacheWrite += usage.cost.cacheWrite;
  total.cost.total += usage.cost.total;
}

export function accumulateUsage(
  totals: Record<string, JsonRepresentation<Usage>>,
  modelKey: string,
  usage: Usage | JsonRepresentation<Usage>,
): void {
  const existing = Object.hasOwn(totals, modelKey) ? totals[modelKey] : undefined;
  if (existing === undefined) {
    const copy = copyJson(usage, {
      omitUndefinedProperties: true,
    }) as JsonRepresentation<Usage>;
    try {
      Object.defineProperty(totals, modelKey, {
        value: copy,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } catch (error) {
      // Chord Draft proxies reject defineProperty while their set trap safely isolates reserved keys.
      if (error instanceof TypeError && Object.isExtensible(totals)) {
        totals[modelKey] = copy;
      } else {
        throw error;
      }
    }
  } else {
    addUsage(existing, usage);
  }
}

function mergeModelUsage(
  models: Record<string, JsonRepresentation<Usage>>,
  extra: Readonly<Record<string, JsonRepresentation<Usage>>>,
): void {
  for (const [modelKey, usage] of Object.entries(extra)) {
    accumulateUsage(models, modelKey, usage);
  }
}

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

export async function scanDailyUsageDeltas(
  reader: DailyUsageReader,
  routerConversationId: ConversationId,
  context: Context,
): Promise<DailyUsageScan> {
  const [snapshot, tickets] = await Promise.all([
    reader.snapshot(DailyUsageDoc, context),
    listStoredTickets(reader, context),
  ]);
  const convIds = new Set<ConversationId>([routerConversationId]);
  for (const ticket of tickets) {
    if (ticket.run !== undefined) convIds.add(ticket.run.conversationId as ConversationId);
  }

  const initialCursors = snapshot?.cursors ?? {};
  const scannedDeltas = await Promise.all(
    [...convIds].map(async (convId): Promise<ConversationUsageDelta | undefined> => {
      const conv = await reader.conversation(convId, context);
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
  return { snapshot, deltas };
}

export function mergeDailyUsageBuckets(scan: DailyUsageScan): DailyUsageBucket[] {
  const merged: Record<string, DailyUsageBucketStats> = {};
  for (const [date, stats] of Object.entries(scan.snapshot?.buckets ?? {})) {
    merged[date] = { ...stats };
  }
  const initialCursors = scan.snapshot?.cursors ?? {};
  for (const delta of scan.deltas) {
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

export async function readDailyUsage(
  reader: DailyUsageReader,
  routerConversationId: ConversationId,
  context: Context,
): Promise<DailyUsageBucket[]> {
  const scan = await scanDailyUsageDeltas(reader, routerConversationId, context);
  return mergeDailyUsageBuckets(scan);
}

export async function persistDailyUsageDeltas(
  writer: DailyUsageWriter,
  deltas: readonly ConversationUsageDelta[],
  context: Context,
): Promise<DailyUsageBucket[]> {
  return writer.commit(async (tx) => {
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
}

export async function projectDailyUsage(
  harness: Harness,
  routerConversationId: ConversationId,
  context: Context,
): Promise<DailyUsageBucket[]> {
  const scan = await scanDailyUsageDeltas(harness, routerConversationId, context);
  if (scan.deltas.length === 0) {
    return formatDailyUsageBuckets(scan.snapshot?.buckets ?? {});
  }
  try {
    return await persistDailyUsageDeltas(harness, scan.deltas, context);
  } catch (error) {
    if (!(error instanceof ReadOnlySession)) throw error;
    return mergeDailyUsageBuckets(scan);
  }
}

export function usageTotals(bucket: Readonly<Record<string, JsonRepresentation<Usage>>>) {
  return usageRoleTotals([bucket]);
}

function usageRoleTotals(buckets: Readonly<Record<string, JsonRepresentation<Usage>>>[]) {
  let totalTokens = 0;
  let cost = 0;
  for (let i = 0; i < buckets.length; i++) {
    const bucket = buckets[i];
    if (bucket === undefined) continue;
    for (const key in bucket) {
      if (!Object.hasOwn(bucket, key)) continue;
      const usage = bucket[key];
      if (usage === undefined) continue;
      totalTokens += usage.totalTokens;
      cost += usage.cost.total;
    }
  }
  return { totalTokens, cost };
}

function cloneUsageRecord(
  source: Readonly<Record<string, JsonRepresentation<Usage>>>,
): Record<string, JsonRepresentation<Usage>> {
  const out: Record<string, JsonRepresentation<Usage>> = {};
  for (const key in source) {
    if (!Object.hasOwn(source, key)) continue;
    const usage = source[key];
    if (usage === undefined) continue;
    out[key] = { ...usage, cost: { ...usage.cost } };
  }
  return out;
}

export type TicketUsageTotals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
};

export function sumUsageTotals(
  buckets: readonly Readonly<Record<string, JsonRepresentation<Usage>>>[],
): TicketUsageTotals {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
  for (const bucket of buckets) {
    for (const usage of Object.values(bucket)) {
      totals.input += usage.input;
      totals.output += usage.output;
      totals.cacheRead += usage.cacheRead;
      totals.cacheWrite += usage.cacheWrite;
      totals.totalTokens += usage.totalTokens;
      totals.cost += usage.cost.total;
    }
  }
  return totals;
}

export async function ticketUsage(
  harness: Harness,
  context: Context,
): Promise<Record<string, TicketUsageTotals>> {
  const tickets = await listStoredTickets(harness, context);
  const entries = await Promise.all(
    tickets.map(async ({ id, run }) => {
      if (run === undefined) return undefined;
      const doc = await harness.snapshot(UsageDoc, run.conversationId as ConversationId, context);
      if (doc === undefined) return undefined;
      const totals = sumUsageTotals([doc.models, doc.tools]);
      return totals.totalTokens > 0 || totals.cost > 0 ? ([id, totals] as const) : undefined;
    }),
  );
  return Object.fromEntries(entries.filter((entry) => entry !== undefined));
}

export async function projectUsage(
  harness: Harness,
  routerConversationId: ConversationId,
  context: Context,
): Promise<{ usage: UsageState; byRole: ProjectUsageRoles }> {
  const [total, router, workers, compactionUsage, memorySummaries] = await Promise.all([
    harness.usage(context),
    harness.snapshot(UsageDoc, routerConversationId, context),
    listStoredTickets(harness, context).then((tickets) =>
      Promise.all(
        tickets.flatMap(({ run }) =>
          run === undefined
            ? []
            : [harness.snapshot(UsageDoc, run.conversationId as ConversationId, context)],
        ),
      ),
    ),
    harness.snapshot(CompactionUsageDoc, context),
    harness.snapshot(MemorySummariesDoc, context),
  ]);
  const combined: UsageState = {
    models: cloneUsageRecord(total.models),
    tools: cloneUsageRecord(total.tools),
  };
  mergeModelUsage(combined.models, compactionUsage?.models ?? {});
  mergeModelUsage(combined.models, memorySummaries?.usage ?? {});
  return {
    usage: combined,
    byRole: {
      router: usageRoleTotals([router?.models ?? {}, router?.tools ?? {}]),
      worker: usageRoleTotals(
        workers.flatMap((worker) => (worker ? [worker.models, worker.tools] : [])),
      ),
      compaction: usageRoleTotals([compactionUsage?.models ?? {}]),
      dreamer: usageRoleTotals([memorySummaries?.usage ?? {}]),
    },
  };
}
