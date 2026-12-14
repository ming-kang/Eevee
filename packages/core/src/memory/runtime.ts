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
import { dream, nextDream } from "./dreamer.ts";
import { assistantText, syncEvents } from "./projection.ts";
import { type Episode, EpisodesDoc, type MemoryIndex } from "./records.ts";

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
  episodes?: Episode[];
  inspected: number;
  through: number;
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
      if (!batch.episodes || signal.aborted) return;
      const doc = await tx.doc(EpisodesDoc);
      doc.episodes.push(...batch.episodes);
      doc.inspected = batch.inspected;
      doc.inspectedThrough = batch.through;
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
    const batch = nextDream(index, state?.episodes.at(-1), state?.inspected ?? 0, Date.now());
    if (!batch) return;
    if ("wait" in batch) {
      this.#schedule(batch.wait);
      return;
    }
    const last = batch.events.at(-1);
    if (!last) return;
    const publication: Publication = {
      model: `${choice.provider}/${choice.modelId}`,
      usage: [],
      inspected: last.id + 1,
      through: last.entryId,
    };
    try {
      publication.episodes = await dream(deps.models(), choice, batch, signal, (usage) =>
        publication.usage.push(usage),
      );
    } catch (error) {
      if (signal.aborted) return;
      if (publication.usage.length) await this.#publish(publication, signal);
      throw error;
    }
    if (signal.aborted) return;
    this.#pending = publication;
    await this.#publish(publication, signal);
    this.#failures = this.#retryAt = 0;
    if (index.position().count > publication.inspected) this.#dream.request();
  }
}
