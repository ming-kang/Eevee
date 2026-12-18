import type { Context } from "@earendil-works/chord/context";
import type { Message, Usage } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  type CommitObservation,
  type Conversation,
  type EntryId,
  type Harness,
  LiveDoc,
} from "@earendil-works/pi-durable";
import { DreamerUsageDoc } from "../docs.ts";
import type { OpenProjectDeps } from "../project.ts";
import { SerialPass } from "../serial-pass.ts";
import { accumulateUsage } from "../usage.ts";
import { DreamCapacityError, type DreamResult, dream } from "./dreamer.ts";
import { assistantText, syncEvents } from "./projection.ts";
import { EpisodesDoc, type MemoryIndex } from "./records.ts";

const RETRY = [15_000, 60_000, 240_000, 900_000];
const IDLE_MS = 60 * 60_000;

export function needsIdleRefresh(messages: readonly Message[], now: number): boolean {
  let load = 0;
  for (const message of messages) {
    if (message.role === "system") continue;
    if (now - message.timestamp < IDLE_MS) return false;
    if (message.role === "toolResult") load += estimateMessageTokens(message);
  }
  return load >= 80_000;
}

type Options = {
  harness: Harness;
  root: Conversation;
  index: MemoryIndex;
  context: Context;
  deps: Pick<OpenProjectDeps, "models" | "config" | "onError" | "settings">;
};

type Publication = {
  model: string;
  usage: Usage[];
  result?: DreamResult;
};

export class RouterMemory {
  readonly #options: Options;
  readonly #scan: SerialPass;
  readonly #dream: SerialPass;
  readonly #observer: CommitObservation;
  #ready = false;
  #controller = new AbortController();
  #timer?: ReturnType<typeof setTimeout>;
  #debounce?: ReturnType<typeof setTimeout>;
  #lastActivity = 0;
  #failures = 0;
  #retryAt = 0;
  #pending?: Publication;

  constructor(options: Options) {
    this.#options = options;
    const { harness, root, index, context, deps } = options;
    const onError = (error: unknown) => {
      if (!context.abortSignal?.aborted) deps.onError?.(error);
    };
    this.#dream = new SerialPass(() => this.#organize(), {
      onError: (error) => {
        if (context.abortSignal?.aborted) return;
        if (error instanceof DreamCapacityError) return onError(error);
        const delay = RETRY[Math.min(this.#failures++, RETRY.length - 1)] ?? 900_000;
        this.#retryAt = Date.now() + delay;
        this.#schedule(delay);
        onError(error);
      },
    });
    this.#scan = new SerialPass(
      async () => {
        this.#ready = false;
        await syncEvents(root, index, (from, entry) => this.#invalidate(from, entry), context);
        this.#ready = true;
        this.#dream.request();
      },
      { onError },
    );
    this.#observer = harness.observeCommits({
      advance: ({ changes }) => {
        if (
          !changes.some(
            (change) => change.type === "entry" && change.value.conversationId === root.id,
          )
        )
          return;
        this.#lastActivity = Date.now();
        this.#debounce ??= setTimeout(() => {
          this.#debounce = undefined;
          this.#scan.request();
        }, 100).unref();
      },
      end: () => undefined,
    });
    this.#scan.request();
  }

  async snapshot(context: Context) {
    context.abortSignal?.throwIfAborted();
    const { index, harness } = this.#options;
    clearTimeout(this.#debounce);
    this.#debounce = undefined;
    this.#scan.request();
    await this.#scan.idle();
    if (!this.#ready) throw new Error("Router memory index is unavailable");
    const state = await harness.snapshot(EpisodesDoc, context);
    return { index, episodes: state?.episodes ?? [] };
  }

  async history(firstKept: EntryId, context: Context) {
    const [{ index, episodes }, view] = await Promise.all([
      this.snapshot(context),
      this.#options.root.context(context),
    ]);
    const count = index.countBefore(firstKept);
    const covered = count ? index.read(count - 1, count)[0]?.entryId : undefined;
    const partial: string[] = [];
    let live = 0;
    for (const [i, entry] of view.entries.entries()) {
      if (entry.head !== undefined || entry.id <= (covered ?? 0)) continue;
      for (const message of view.contributions[i] ?? []) {
        if (entry.id >= firstKept) {
          if (message.role !== "system") live += estimateMessageTokens(message);
        } else {
          const text = assistantText(message);
          if (text) partial.push(text);
        }
      }
    }
    return { index, episodes, count, live, partial: partial.join("\n\n") };
  }

  async refreshIfIdle(context: Context): Promise<void> {
    const { root, deps, harness } = this.#options;
    if (Date.now() - this.#lastActivity < IDLE_MS || deps.settings?.compaction?.enabled === false)
      return;
    try {
      const live = await harness.snapshot(LiveDoc, root.id, context);
      if (live?.run || live?.compactions?.length) return;
      const { messages } = await root.context(context);
      if (!needsIdleRefresh(messages, Date.now())) return;
      const { index } = await this.snapshot(context);
      if (!index.position().count) return;
      const task = await root.compact(undefined, context);
      await harness.waitForTask(task, context);
    } catch (error) {
      context.abortSignal?.throwIfAborted();
      deps.onError?.(error);
    }
  }

  get busy(): boolean {
    return (
      this.#scan.active ||
      this.#dream.active ||
      this.#debounce !== undefined ||
      this.#pending !== undefined
    );
  }

  reconfigure(): void {
    this.#controller.abort();
    this.#controller = new AbortController();
    this.#pending = undefined;
    this.#failures = this.#retryAt = 0;
    clearTimeout(this.#timer);
    this.#dream.request();
  }

  async close(): Promise<void> {
    this.#observer.detach();
    this.#controller.abort();
    this.#scan.close();
    this.#dream.close();
    clearTimeout(this.#debounce);
    clearTimeout(this.#timer);
    await Promise.all([this.#scan.idle(), this.#dream.idle()]);
    this.#options.index.close();
  }

  async #invalidate(from: number, entry: number): Promise<void> {
    const { harness, context } = this.#options;
    this.reconfigure();
    const state = await harness.snapshot(EpisodesDoc, context);
    if (!state || state.inspectedThrough >= entry || state.inspected <= from) return;
    await harness.commit(async (tx) => {
      const doc = await tx.doc(EpisodesDoc);
      while ((doc.episodes.at(-1)?.end ?? 0) > from) doc.episodes.pop();
      doc.inspected = doc.episodes.at(-1)?.end ?? 0;
      doc.inspectedThrough = entry;
    }, context);
  }

  #schedule(delay: number): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#dream.request(), Math.min(delay, 2_147_483_647)).unref();
  }

  async #publish(batch: Publication, signal: AbortSignal): Promise<void> {
    const { harness, context } = this.#options;
    await harness.commit(async (tx) => {
      const totals = await tx.doc(DreamerUsageDoc);
      for (const usage of batch.usage) accumulateUsage(totals.models, batch.model, usage);
      if (!batch.result || signal.aborted) return;
      const doc = await tx.doc(EpisodesDoc);
      doc.episodes.push(...batch.result.episodes);
      doc.inspected = batch.result.last.id + 1;
      doc.inspectedThrough = batch.result.last.entryId;
    }, context);
    if (batch === this.#pending) this.#pending = undefined;
  }

  async #organize(): Promise<void> {
    const { harness, index, deps, context } = this.#options;
    const choice = deps.config.current().modelSlots?.dreamer;
    const { signal } = this.#controller;
    if (!choice || !this.#ready || signal.aborted) return;
    if (this.#retryAt > Date.now()) return;
    clearTimeout(this.#timer);
    if (this.#pending) await this.#publish(this.#pending, signal);
    const state = await harness.snapshot(EpisodesDoc, context);
    if (signal.aborted || !this.#ready) return;
    const model = `${choice.provider}/${choice.modelId}`;
    const usage: Usage[] = [];
    const result = await dream({
      models: deps.models(),
      choice,
      index,
      previous: state?.episodes.at(-1),
      inspected: state?.inspected ?? 0,
      signal,
      record: (entry) => usage.push(entry),
    }).catch(async (error: unknown) => {
      if (signal.aborted) return;
      if (usage.length) await this.#publish({ model, usage }, signal);
      throw error;
    });
    if (signal.aborted || !result) return;
    if ("wait" in result) return this.#schedule(result.wait);
    this.#pending = { model, usage, result };
    await this.#publish(this.#pending, signal);
    this.#failures = this.#retryAt = 0;
    if (index.position().count > result.last.id + 1) this.#dream.request();
  }
}
