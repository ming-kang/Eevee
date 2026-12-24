import type { Context } from "@earendil-works/chord/context";
import { copyJson, type JsonRepresentation } from "@earendil-works/chord/json";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type ConversationId,
  type Cursor,
  type EntryId,
  type Harness,
  ReadOnlySession,
  UsageDoc,
  type UsageState,
} from "@earendil-works/pi-durable";
import type { DailyUsageBucket, ProjectUsageRoles, TicketUsage } from "@eevee/protocol";
import {
  CompactionUsageDoc,
  type DailyUsageBucketStats,
  DailyUsageDoc,
  type DailyUsageState,
  WorkerRunDoc,
} from "./docs.ts";
import { listStoredTickets } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";

type ScannedUsageTurn = DailyUsageBucketStats & {
  readonly entryId: number;
  readonly date: string;
};

type ConversationUsageDelta = {
  readonly convKey: string;
  readonly maxEntryId: number;
  readonly items: readonly ScannedUsageTurn[];
};

const DAILY_ENTRY_PAGE_LIMIT = 500;

export function accumulateUsage(
  totals: Record<string, JsonRepresentation<Usage>>,
  modelKey: string,
  usage: Usage | JsonRepresentation<Usage>,
): void {
  const total = Object.hasOwn(totals, modelKey) ? totals[modelKey] : undefined;
  if (!total) {
    totals[modelKey] = copyJson(usage, {
      omitUndefinedProperties: true,
    }) as JsonRepresentation<Usage>;
    return;
  }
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

function usageTurn(
  entryId: number,
  { timestamp, usage }: AssistantMessage,
): ScannedUsageTurn | undefined {
  if (!(timestamp > 0) || timestamp > 8.64e15 || !usage) return;
  const valid = (value: number) => (Number.isFinite(value) && value >= 0 ? value : 0);
  const input = valid(usage.input);
  const output = valid(usage.output);
  const cacheRead = valid(usage.cacheRead);
  const cacheWrite = valid(usage.cacheWrite);
  return {
    entryId,
    date: new Date(timestamp).toISOString().slice(0, 10),
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: valid(usage.totalTokens) || input + output + cacheRead + cacheWrite,
    cost: valid(usage.cost?.total),
    turns: 1,
  };
}

function formatDailyUsageBuckets(
  buckets: Readonly<Record<string, DailyUsageBucketStats>>,
): DailyUsageBucket[] {
  return Object.entries(buckets)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, stats]) => ({ date, ...stats }));
}

async function workerConversationIds(
  harness: Harness,
  context: Context,
): Promise<ConversationId[]> {
  const ids: ConversationId[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await harness.commit((tx) => tx.scanConversations({}, 128, cursor), context);
    const workers = await Promise.all(
      page.items.map(async ({ id }) =>
        (await harness.snapshot(WorkerRunDoc, id, context)) ? id : undefined,
      ),
    );
    for (const id of workers) if (id !== undefined) ids.push(id);
    cursor = page.next;
  } while (cursor !== undefined);
  return ids;
}

async function dailyUsage(
  reader: Harness,
  convIds: ConversationId[],
  context: Context,
): Promise<DailyUsageBucket[]> {
  const snapshot = await reader.snapshot(DailyUsageDoc, context);
  const scannedDeltas = await Promise.all(
    convIds.map(async (convId): Promise<ConversationUsageDelta | undefined> => {
      const conv = await reader.conversation(convId, context);
      if (!conv) return undefined;
      const convKey = String(convId);
      const lastCursor = snapshot?.cursors[convKey] ?? 0;
      const minEntryId = (lastCursor + 1) as EntryId;
      let maxEntryId = lastCursor;
      const items: ScannedUsageTurn[] = [];
      let pageCursor: Cursor | undefined;
      do {
        const page = await conv.entries(
          { minEntryId, order: "ascending" },
          DAILY_ENTRY_PAGE_LIMIT,
          pageCursor,
          context,
        );
        for (const entry of page.items) {
          maxEntryId = entry.id;
          if (!AssistantEntry.is(entry) || entry.conversationId !== convId) continue;
          for (const msg of entry.model ?? []) {
            if (msg.role !== "assistant") continue;
            const turn = usageTurn(entry.id, msg);
            if (turn) items.push(turn);
          }
        }
        pageCursor = page.next;
      } while (pageCursor !== undefined);
      if (maxEntryId <= lastCursor) return undefined;
      return { convKey, maxEntryId, items };
    }),
  );

  const deltas = scannedDeltas.filter((delta) => delta !== undefined);
  if (!deltas.length) return formatDailyUsageBuckets(snapshot?.buckets ?? {});
  try {
    return await reader.commit(
      async (tx) => applyDailyDeltas(await tx.doc(DailyUsageDoc), deltas),
      context,
    );
  } catch (error) {
    if (!(error instanceof ReadOnlySession)) throw error;
    return applyDailyDeltas(structuredClone(snapshot ?? { buckets: {}, cursors: {} }), deltas);
  }
}

function applyDailyDeltas(doc: DailyUsageState, deltas: ConversationUsageDelta[]) {
  for (const { convKey, items, maxEntryId } of deltas) {
    const cursor = doc.cursors[convKey] ?? 0;
    if (maxEntryId <= cursor) continue;
    for (const { entryId, date, ...stats } of items) {
      if (entryId <= cursor) continue;
      const bucket = doc.buckets[date];
      if (!bucket) {
        doc.buckets[date] = stats;
        continue;
      }
      bucket.input += stats.input;
      bucket.output += stats.output;
      bucket.cacheRead += stats.cacheRead;
      bucket.cacheWrite += stats.cacheWrite;
      bucket.totalTokens += stats.totalTokens;
      bucket.cost += stats.cost;
      bucket.turns += stats.turns;
    }
    doc.cursors[convKey] = maxEntryId;
  }
  return formatDailyUsageBuckets(doc.buckets);
}

function usageRoleTotals(buckets: Readonly<Record<string, JsonRepresentation<Usage>>>[]) {
  const { totalTokens, cost } = sumUsageTotals(buckets);
  return { totalTokens, cost };
}

function sumUsageTotals(
  buckets: readonly Readonly<Record<string, JsonRepresentation<Usage>>>[],
): TicketUsage {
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
): Promise<Record<string, TicketUsage>> {
  const tickets = await listStoredTickets(harness, context);
  const entries = await Promise.all(
    tickets.map(async ({ id, workers }) => {
      const usage = await Promise.all(
        workers.map((worker) =>
          harness.snapshot(UsageDoc, workerConversationId(worker.id), context),
        ),
      );
      const totals = sumUsageTotals(
        usage.flatMap((doc) => (doc === undefined ? [] : [doc.models, doc.tools])),
      );
      return totals.totalTokens > 0 || totals.cost > 0 ? ([id, totals] as const) : undefined;
    }),
  );
  return Object.fromEntries(entries.filter((entry) => entry !== undefined));
}

export async function projectUsage(
  harness: Harness,
  routerConversationId: ConversationId,
  context: Context,
): Promise<{ usage: UsageState; byRole: ProjectUsageRoles; daily: DailyUsageBucket[] }> {
  const workerIds = workerConversationIds(harness, context);
  const [usage, router, workers, compactionUsage, daily] = await Promise.all([
    harness.usage(context),
    harness.snapshot(UsageDoc, routerConversationId, context),
    workerIds.then((ids) => Promise.all(ids.map((id) => harness.snapshot(UsageDoc, id, context)))),
    harness.snapshot(CompactionUsageDoc, context),
    workerIds.then((ids) => dailyUsage(harness, [routerConversationId, ...ids], context)),
  ]);
  for (const [model, extra] of Object.entries(compactionUsage?.models ?? {}))
    accumulateUsage(usage.models, model, extra);
  return {
    usage,
    daily,
    byRole: {
      router: usageRoleTotals([router?.models ?? {}, router?.tools ?? {}]),
      worker: usageRoleTotals(
        workers.flatMap((worker) => (worker ? [worker.models, worker.tools] : [])),
      ),
      compaction: usageRoleTotals([compactionUsage?.models ?? {}]),
    },
  };
}
