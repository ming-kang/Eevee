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
import { isLocalOverflow } from "./request-window.ts";
import { listStoredTickets } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";

type UsageItem = DailyUsageBucketStats & {
  readonly convKey: string;
  readonly date: string;
};

const DAILY_ENTRY_PAGE_LIMIT = 500;

function usageItems(entry: EntryRecord): UsageItem[] {
  if (!AssistantEntry.is(entry)) return [];
  const items: UsageItem[] = [];
  for (const message of entry.model ?? []) {
    if (message.role !== "assistant" || isLocalOverflow(message)) continue;
    const item = usageTurn(entry.conversationId, message);
    if (item) items.push(item);
  }
  return items;
}

function usageTurn(
  conversationId: ConversationId,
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
  readonly #routerConversationId: ConversationId;
  readonly #context: Context;
  readonly #onError: ((error: unknown) => void) | undefined;
  readonly #observation: CommitObservation;
  readonly #pending = new Map<number, UsageItem[]>();
  #running: Promise<void> | undefined;
  #caughtUp = false;
  #scheduled = false;
  #closed = false;

  constructor(
    harness: Harness,
    routerConversationId: ConversationId,
    context: Context,
    onError?: (error: unknown) => void,
  ) {
    this.#harness = harness;
    this.#routerConversationId = routerConversationId;
    this.#context = context;
    this.#onError = onError;
    this.#observation = harness.observeCommits({
      advance: ({ changes }) => {
        if (this.#closed) return;
        for (const change of changes) if (change.type === "entry") this.#add(change.value);
        if (this.#pending.size > 0) this.#schedule();
      },
      end: () => {},
    });
    void this.#drain();
  }

  #add(entry: EntryRecord): void {
    const items = usageItems(entry);
    if (items.length > 0) this.#pending.set(entry.id, items);
  }

  #schedule(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(async () => {
      await this.#running;
      this.#scheduled = false;
      await this.#drain();
    });
  }

  #drain(): Promise<void> {
    this.#running ??= this.#save().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  // Cursors only move forward, so nothing newer may be saved before older entries are.
  async #save(): Promise<void> {
    try {
      if (!this.#caughtUp) {
        await this.#catchUp();
        this.#caughtUp = true;
      }
      while (!this.#closed && this.#pending.size > 0) await this.#commitPending();
    } catch (error) {
      if (error instanceof ReadOnlySession) this.#pending.clear();
      else if (!this.#closed) this.#onError?.(error);
    }
  }

  async #catchUp(): Promise<void> {
    const snapshot = await this.#harness.snapshot(DailyUsageDoc, this.#context);
    const convIds = new Set([
      this.#routerConversationId,
      ...(await workerConversationIds(this.#harness, this.#context)),
    ]);
    for (const convId of convIds) {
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
        for (const entry of page.items) this.#add(entry);
        cursor = page.next;
      } while (cursor !== undefined);
    }
  }

  async #commitPending(): Promise<void> {
    const batch = [...this.#pending];
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(DailyUsageDoc);
      const saved = { ...doc.cursors };
      for (const [entryId, items] of batch) {
        for (const item of items) {
          if (entryId <= (saved[item.convKey] ?? 0)) continue;
          addDailyItem(doc.buckets, item);
          doc.cursors[item.convKey] = Math.max(doc.cursors[item.convKey] ?? 0, entryId);
        }
      }
    }, this.#context);
    for (const [entryId] of batch) this.#pending.delete(entryId);
  }

  async flush(): Promise<void> {
    await this.#running;
    await this.#drain();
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
