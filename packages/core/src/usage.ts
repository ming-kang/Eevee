import type { Context } from "@earendil-works/chord/context";
import type { JsonRepresentation } from "@earendil-works/chord/json";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type CommitObservation,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Harness,
  ReadOnlySession,
  UsageDoc,
  type UsageState,
} from "@earendil-works/pi-durable";
import type { DailyUsageBucket, ProjectUsageRoles, TicketUsage } from "@eevee/protocol";
import {
  CompactionTotalsDoc,
  type DailyUsageBucketStats,
  DailyUsageDoc,
  WorkerRunDoc,
} from "./docs.ts";
import { listStoredTickets } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";

type UsageItem = DailyUsageBucketStats & {
  readonly convKey: string;
  readonly entryId: number;
  readonly date: string;
};

const DAILY_ENTRY_PAGE_LIMIT = 500;

function usageItems(entry: EntryRecord): UsageItem[] {
  if (!AssistantEntry.is(entry)) return [];
  const items: UsageItem[] = [];
  for (const message of entry.model ?? []) {
    if (message.role !== "assistant") continue;
    const item = usageTurn(entry.conversationId, entry.id, message);
    if (item) items.push(item);
  }
  return items;
}

function usageTurn(
  conversationId: ConversationId,
  entryId: number,
  { timestamp, usage }: AssistantMessage,
): UsageItem | undefined {
  if (!(timestamp > 0) || timestamp > 8.64e15 || !usage) return;
  const valid = (value: number) => (Number.isFinite(value) && value >= 0 ? value : 0);
  const input = valid(usage.input);
  const output = valid(usage.output);
  const cacheRead = valid(usage.cacheRead);
  const cacheWrite = valid(usage.cacheWrite);
  return {
    convKey: String(conversationId),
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

function addDailyItem(
  buckets: Record<string, DailyUsageBucketStats>,
  { date, ...stats }: UsageItem,
) {
  const bucket = buckets[date];
  if (!bucket) {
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
  bucket.input += stats.input;
  bucket.output += stats.output;
  bucket.cacheRead += stats.cacheRead;
  bucket.cacheWrite += stats.cacheWrite;
  bucket.totalTokens += stats.totalTokens;
  bucket.cost += stats.cost;
  bucket.turns += stats.turns;
}

export class DailyUsageTracker {
  readonly #harness: Harness;
  readonly #context: Context;
  readonly #onError: ((error: unknown) => void) | undefined;
  readonly #observation: CommitObservation;
  readonly #applied = new Set<number>();
  readonly #pending: UsageItem[] = [];
  #chain: Promise<void> = Promise.resolve();
  readonly #ready: Promise<void>;
  #scheduled = false;
  #closed = false;

  constructor(
    harness: Harness,
    routerConversationId: ConversationId,
    context: Context,
    onError?: (error: unknown) => void,
  ) {
    this.#harness = harness;
    this.#context = context;
    this.#onError = onError;
    this.#observation = harness.observeCommits({
      advance: ({ changes }) => {
        if (this.#closed) return;
        let added = false;
        for (const change of changes) {
          if (change.type !== "entry") continue;
          for (const item of usageItems(change.value)) {
            this.#pending.push(item);
            added = true;
          }
        }
        if (added) this.#schedule();
      },
      end: () => {},
    });
    this.#ready = this.#catchUp(routerConversationId).catch((error) => {
      if (!this.#closed) this.#onError?.(error);
    });
  }

  async #catchUp(routerConversationId: ConversationId): Promise<void> {
    const snapshot = await this.#harness.snapshot(DailyUsageDoc, this.#context);
    const convIds = [
      ...new Set([
        routerConversationId,
        ...(await workerConversationIds(this.#harness, this.#context)),
      ]),
    ];
    for (const convId of convIds) {
      if (this.#closed) return;
      const conversation = await this.#harness.conversation(convId, this.#context);
      if (!conversation) continue;
      const lastCursor = snapshot?.cursors[String(convId)] ?? 0;
      let cursor: Cursor | undefined;
      do {
        const page = await conversation.entries(
          { minEntryId: (lastCursor + 1) as EntryId, order: "ascending" },
          DAILY_ENTRY_PAGE_LIMIT,
          cursor,
          this.#context,
        );
        for (const entry of page.items) {
          for (const item of usageItems(entry)) this.#pending.push(item);
        }
        cursor = page.next;
      } while (cursor !== undefined && !this.#closed);
    }
    this.#enqueue();
    await this.#chain;
  }

  #schedule() {
    if (this.#scheduled || this.#closed) return;
    this.#scheduled = true;
    queueMicrotask(() => this.#enqueue());
  }

  #enqueue(): Promise<void> {
    this.#scheduled = false;
    if (this.#closed || this.#pending.length === 0) return this.#chain;
    const batch = this.#pending
      .splice(0)
      .sort((a, b) =>
        a.convKey < b.convKey ? -1 : a.convKey > b.convKey ? 1 : a.entryId - b.entryId,
      );
    this.#chain = this.#chain.then(async () => {
      if (this.#closed) return;
      const seen = new Set<number>();
      const fresh = batch.filter((item) => {
        if (this.#applied.has(item.entryId) || seen.has(item.entryId)) return false;
        seen.add(item.entryId);
        return true;
      });
      if (fresh.length === 0) return;
      const addedIds: number[] = [];
      try {
        await this.#harness.commit(async (tx) => {
          const doc = await tx.doc(DailyUsageDoc);
          for (const item of fresh) {
            if (this.#applied.has(item.entryId)) continue;
            addDailyItem(doc.buckets, item);
            doc.cursors[item.convKey] = Math.max(doc.cursors[item.convKey] ?? 0, item.entryId);
            addedIds.push(item.entryId);
          }
        }, this.#context);
        for (const id of addedIds) this.#applied.add(id);
      } catch (error) {
        if (error instanceof ReadOnlySession) return;
        this.#onError?.(error);
      }
    });
    return this.#chain;
  }

  async flush(): Promise<void> {
    await this.#ready;
    do {
      this.#enqueue();
      await this.#chain;
    } while (!this.#closed && this.#pending.length > 0);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#observation.detach();
    await this.flush();
    this.#closed = true;
  }
}

function usageRoleTotals(buckets: Readonly<Record<string, JsonRepresentation<Usage>>>[]) {
  const { totalTokens, cost } = sumUsageTotals(buckets);
  return { totalTokens, cost };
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
  const [usage, router, compactionTotals, daily] = await Promise.all([
    harness.usage(context),
    harness.snapshot(UsageDoc, routerConversationId, context),
    harness.snapshot(CompactionTotalsDoc, context),
    harness.snapshot(DailyUsageDoc, context),
  ]);
  const routerTotals = usageRoleTotals([router?.models ?? {}, router?.tools ?? {}]);
  const allTotals = usageRoleTotals([usage.models, usage.tools]);
  return {
    usage,
    daily: formatDailyUsageBuckets(daily?.buckets ?? {}),
    byRole: {
      router: routerTotals,
      worker: {
        totalTokens: allTotals.totalTokens - routerTotals.totalTokens,
        cost: allTotals.cost - routerTotals.cost,
      },
      compaction: {
        totalTokens: compactionTotals?.totalTokens ?? 0,
        cost: compactionTotals?.cost ?? 0,
      },
    },
  };
}
