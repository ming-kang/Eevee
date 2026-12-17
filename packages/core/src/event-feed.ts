import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  AssistantEntry,
  type CommitObservation,
  type EntryRecord,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import {
  deepEqualJson,
  type EeveeEvent,
  extractContentText,
  type RouterSummary,
} from "@eevee/protocol";
import { ProjectIndexDoc } from "./docs.ts";
import { appendEvents, type EventDraft, EventsDoc, readLatestSeq } from "./events.ts";
import { SerialPass } from "./serial-pass.ts";
import { DELIBERATE_FAILURE_REASONS, readRouterSummary } from "./views.ts";

export type ProjectEventListener = {
  readonly event?: (event: EeveeEvent) => void;
  readonly live?: (router: RouterSummary) => void;
};

type FeedOptions = {
  readonly context?: Context;
  readonly onError?: (error: unknown) => void;
  readonly onAssistantEntry?: (entry: EntryRecord) => void;
};

type RunMark = { readonly running: boolean; readonly failure?: { reason: string } };

function runMark(value: Record<string, unknown>): RunMark {
  const failure = value.runFailure as { reason?: unknown } | undefined;
  return {
    running: value.run !== undefined,
    ...(typeof failure?.reason === "string" ? { failure: { reason: failure.reason } } : {}),
  };
}

function visibleReplyTimestamp(entry: EntryRecord): number | undefined {
  let at: number | undefined;
  for (const message of entry.model ?? []) {
    if (
      message.role !== "assistant" ||
      message.stopReason === "toolUse" ||
      message.stopReason === "error" ||
      message.stopReason === "aborted"
    ) {
      continue;
    }
    if (!extractContentText(message.content).trim()) continue;
    at = Math.max(at ?? 0, typeof message.timestamp === "number" ? message.timestamp : Date.now());
  }
  return at;
}

export class ProjectEventFeed {
  readonly #harness: Harness;
  readonly #context: Context;
  readonly #listeners = new Set<ProjectEventListener>();
  readonly #observation: CommitObservation;
  readonly #routerPass: SerialPass;
  readonly #routerEvents: EventDraft[] = [];
  #pendingReplyAt: number | undefined;
  #lastSeq: number;
  #router: RouterSummary;
  #routerRunning: boolean;
  #closed = false;

  private constructor(
    harness: Harness,
    initial: { readonly seq: number; readonly router: RouterSummary; readonly running: boolean },
    options: FeedOptions,
  ) {
    this.#harness = harness;
    this.#context = options.context ?? BACKGROUND_CONTEXT;
    this.#lastSeq = initial.seq;
    this.#router = initial.router;
    this.#routerRunning = initial.running;
    this.#routerPass = new SerialPass(
      () => this.#syncRouter(),
      options.onError === undefined ? {} : { onError: options.onError },
    );
    this.#observation = harness.observeCommits({
      advance: (publication) => {
        const fresh: EeveeEvent[] = [];
        let routerTouched = false;
        for (const change of publication.changes) {
          if (
            change.type === "entry" &&
            change.value.conversationId === ROOT_CONVERSATION_ID &&
            AssistantEntry.is(change.value)
          ) {
            options.onAssistantEntry?.(change.value);
            const replyAt = visibleReplyTimestamp(change.value);
            if (replyAt !== undefined) {
              this.#pendingReplyAt = Math.max(this.#pendingReplyAt ?? 0, replyAt);
              routerTouched = true;
            }
            continue;
          }
          if (change.type !== "document" || change.kind !== "change") continue;
          const kind = change.record.kind;
          if (kind === EventsDoc.definition.kind) {
            const events = (change.value as { events?: EeveeEvent[] }).events ?? [];
            for (let i = events.length - 1; i >= 0; i--) {
              const event = events[i];
              if (event === undefined || event.seq <= this.#lastSeq) break;
              fresh.push(event);
            }
            continue;
          }
          if (
            (kind === LiveDoc.definition.kind || kind === AgentDoc.definition.kind) &&
            change.record.scope.kind === "conversation" &&
            change.record.scope.conversationId === ROOT_CONVERSATION_ID
          ) {
            routerTouched = true;
            if (kind === LiveDoc.definition.kind) this.#noteRouterRun(runMark(change.value));
          }
        }
        if (fresh.length > 0) {
          fresh.sort((a, b) => a.seq - b.seq);
          for (const event of fresh) {
            if (event.seq <= this.#lastSeq) continue;
            this.#lastSeq = event.seq;
            this.#emit((listener) => listener.event?.(event));
          }
        }
        if (routerTouched) this.#routerPass.request();
      },
      end: () => undefined,
    });
  }

  static async open(harness: Harness, options: FeedOptions = {}): Promise<ProjectEventFeed> {
    const context = options.context ?? BACKGROUND_CONTEXT;
    const [seq, router, live] = await Promise.all([
      readLatestSeq(harness, context),
      readRouterSummary(harness, context),
      harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, context),
    ]);
    return new ProjectEventFeed(
      harness,
      { seq, router, running: live?.run !== undefined },
      options,
    );
  }

  get seq(): number {
    return this.#lastSeq;
  }

  get router(): RouterSummary {
    return this.#router;
  }

  subscribe(listener: ProjectEventListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  idle(): Promise<void> {
    return this.#routerPass.idle();
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#observation.detach();
    this.#listeners.clear();
    this.#routerPass.close();
    await this.#routerPass.idle();
  }

  #emit(call: (listener: ProjectEventListener) => void): void {
    for (const listener of [...this.#listeners]) {
      try {
        call(listener);
      } catch {}
    }
  }

  #noteRouterRun(mark: RunMark): void {
    if (mark.running === this.#routerRunning) return;
    this.#routerRunning = mark.running;
    if (mark.running) {
      this.#routerEvents.push({ type: "router.run.started", data: {} });
      return;
    }
    const reason = mark.failure?.reason;
    this.#routerEvents.push({
      type: "router.run.ended",
      data:
        reason === undefined
          ? { outcome: "completed" }
          : DELIBERATE_FAILURE_REASONS.has(reason)
            ? { outcome: "aborted", reason }
            : { outcome: "failed", reason },
    });
  }

  async #syncRouter(): Promise<void> {
    if (this.#closed) return;
    const drafts = this.#routerEvents.splice(0, this.#routerEvents.length);
    const replyAt = this.#pendingReplyAt;
    this.#pendingReplyAt = undefined;
    if (drafts.length > 0 || replyAt !== undefined) {
      await this.#harness.commit(async (tx) => {
        if (drafts.length > 0) await appendEvents(tx, drafts);
        if (replyAt !== undefined) {
          const index = await tx.doc(ProjectIndexDoc);
          index.lastRouterReplyAt = Math.max(replyAt, (index.lastRouterReplyAt ?? 0) + 1);
        }
      }, this.#context);
    }
    const router = await readRouterSummary(this.#harness, this.#context);
    if (deepEqualJson(router, this.#router)) return;
    this.#router = router;
    this.#emit((listener) => listener.live?.(router));
  }
}
