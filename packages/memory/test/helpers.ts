import {
  estimateTokens,
  InMemoryLeafStore,
  type MemoryLeaf,
  type MemorySummaryReader,
  type MemorySummaryStore,
  type StoredSummary,
  type SummaryFailure,
  type SummaryUsage,
} from "../src/index.ts";

export function leafStore(lengths: readonly number[]): InMemoryLeafStore {
  const store = new InMemoryLeafStore(1);
  const leaves: MemoryLeaf[] = lengths.map((length, id) => {
    const text = `${id}:${"词".repeat(length)}`;
    return {
      id,
      sourceKey: `${id}`,
      entryId: id + 1,
      source: id % 2 === 0 ? "user" : "assistant",
      at: new Date(2026, 11, 1 + Math.floor(id / 10), 9, id % 60).getTime(),
      text,
      tokens: estimateTokens(text),
      ticketIds: [],
    };
  });
  store.appendBatch({ leaves, cursorEntryId: leaves.length, ready: true });
  return store;
}

export class SummaryMap implements MemorySummaryReader {
  readonly map = new Map<string, StoredSummary>();
  version = 0;

  summary(key: string): StoredSummary | undefined {
    return this.map.get(key);
  }

  set(key: string, text: string): void {
    this.map.set(key, { text, tokens: estimateTokens(text), at: 0 });
    this.version++;
  }
}

export class FakeSummaryStore extends SummaryMap implements MemorySummaryStore {
  readonly failureMap = new Map<string, SummaryFailure>();
  readonly usage: SummaryUsage[] = [];

  failure(key: string): SummaryFailure | undefined {
    return this.failureMap.get(key);
  }

  failures(): Readonly<Record<string, SummaryFailure>> {
    return Object.fromEntries(this.failureMap);
  }

  async commitSummary(
    key: string,
    summary: StoredSummary,
    usage: readonly SummaryUsage[],
  ): Promise<void> {
    this.map.set(key, summary);
    this.failureMap.delete(key);
    this.usage.push(...usage);
    this.version++;
  }

  async commitFailure(
    key: string,
    failure: SummaryFailure,
    usage: readonly SummaryUsage[],
  ): Promise<void> {
    this.failureMap.set(key, failure);
    this.usage.push(...usage);
    this.version++;
  }

  async clearFailures(): Promise<void> {
    this.failureMap.clear();
    this.version++;
  }
}

export async function until(check: () => boolean, label = "condition"): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}
