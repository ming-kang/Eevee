import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonRepresentation } from "@earendil-works/chord/json";
import type { Usage } from "@earendil-works/pi-ai";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import type { MemorySummaryStore, SummaryFailure, SummaryUsage } from "@eevee/memory";
import { MemorySummariesDoc, type MemorySummariesState } from "./docs.ts";
import { MEMORY_PROJECTION_VERSION } from "./memory-projection.ts";
import { accumulateUsage } from "./usage.ts";

const has = (record: object, key: string) => Object.hasOwn(record, key);

export class RouterMemorySummaries implements MemorySummaryStore {
  readonly #harness: Harness;
  #state: MemorySummariesState;
  #version = 0;
  #write: Promise<void> = Promise.resolve();

  private constructor(harness: Harness, state: MemorySummariesState) {
    this.#harness = harness;
    this.#state = state;
  }

  static async open(harness: Harness, context: Context): Promise<RouterMemorySummaries> {
    const snapshot = await harness.snapshot(MemorySummariesDoc, context);
    const summaries = new RouterMemorySummaries(
      harness,
      structuredClone(snapshot ?? MemorySummariesDoc.definition.initial()),
    );
    if (summaries.#state.projectionVersion !== MEMORY_PROJECTION_VERSION) {
      await summaries.#commit((doc) => {
        doc.projectionVersion = MEMORY_PROJECTION_VERSION;
        for (const key of Object.keys(doc.summaries)) delete doc.summaries[key];
        for (const key of Object.keys(doc.failures)) delete doc.failures[key];
      }, context);
    }
    return summaries;
  }

  get version(): number {
    return this.#version;
  }

  summary(key: string): string | undefined {
    return has(this.#state.summaries, key) ? this.#state.summaries[key] : undefined;
  }

  failure(key: string): SummaryFailure | undefined {
    return has(this.#state.failures, key) ? this.#state.failures[key] : undefined;
  }

  failures(): Readonly<Record<string, SummaryFailure>> {
    return this.#state.failures;
  }

  usage(): Readonly<Record<string, JsonRepresentation<Usage>>> {
    return this.#state.usage;
  }

  commitSummary(key: string, summary: string, usage: readonly SummaryUsage[]): Promise<void> {
    return this.#commit((doc) => {
      doc.summaries[key] = summary;
      delete doc.failures[key];
      for (const item of usage) accumulateUsage(doc.usage, item.modelKey, item.usage);
    });
  }

  commitFailure(
    key: string,
    failure: SummaryFailure,
    usage: readonly SummaryUsage[],
  ): Promise<void> {
    return this.#commit((doc) => {
      doc.failures[key] = { ...failure };
      for (const item of usage) accumulateUsage(doc.usage, item.modelKey, item.usage);
    });
  }

  clearFailures(): Promise<void> {
    return this.#commit((doc) => {
      for (const key of Object.keys(doc.failures)) delete doc.failures[key];
    });
  }

  #commit(
    change: (doc: MemorySummariesState) => void,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    const next = this.#write
      .catch(() => undefined)
      .then(async () => {
        await this.#harness.commit(async (tx: Tx) => {
          change(await tx.doc(MemorySummariesDoc));
        }, context);
        change(this.#state);
        this.#version++;
      });
    this.#write = next;
    return next;
  }
}
