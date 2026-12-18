import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  type AgentState,
  AssistantEntry,
  type CommitObservation,
  type CommitPublication,
  type EntryRecord,
  type Harness,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import {
  applyProjectChange,
  deepEqualJson,
  extractContentText,
  type ProjectChange,
  type ProjectState,
  type RouterQuestion,
  summarizeTicket,
} from "@eevee/protocol";
import {
  ProjectIndexDoc,
  RouterQuestionDoc,
  type StoredTicket,
  TicketDoc,
  TodayDoc,
  type TodayPageState,
} from "./docs.ts";
import { EventsDoc } from "./events.ts";
import { durablePass, type SerialPass } from "./serial-pass.ts";
import { TicketResultsDoc } from "./ticket-results.ts";
import { summarizeTodayPage } from "./today-ops.ts";
import { loadProjectView, routerSummary } from "./views.ts";

export type ProjectEventListener = {
  readonly change?: (change: ProjectChange, state: ProjectState) => void;
};

type FeedOptions = {
  readonly context?: Context;
  readonly onError?: (error: unknown) => void;
  readonly onAssistantEntry?: (entry: EntryRecord) => void;
};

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
  readonly #listeners = new Set<ProjectEventListener>();
  readonly #observation: CommitObservation;
  readonly #replyPass: SerialPass;
  readonly #options: FeedOptions;
  #state: ProjectState;
  #pendingReplyAt = 0;

  private constructor(harness: Harness, initial: ProjectState, options: FeedOptions) {
    this.#state = initial;
    this.#options = options;
    const context = options.context ?? BACKGROUND_CONTEXT;
    this.#replyPass = durablePass(
      async () => {
        const at = this.#pendingReplyAt;
        await harness.commit(async (tx) => {
          const index = await tx.doc(ProjectIndexDoc);
          index.lastRouterReplyAt = Math.max(at, index.lastRouterReplyAt ?? 0);
        }, context);
      },
      context,
      options,
    );
    this.#observation = harness.observeCommits({
      advance: (publication) => this.#publish(publication),
      end: () => this.#replyPass.close(),
    });
  }

  static async open(harness: Harness, projectId: string, options: FeedOptions = {}) {
    const initial = await loadProjectView(
      harness,
      projectId,
      options.context ?? BACKGROUND_CONTEXT,
    );
    return new ProjectEventFeed(harness, initial, options);
  }

  snapshot(): ProjectState {
    return structuredClone(this.#state);
  }

  subscribe(listener: ProjectEventListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  idle(): Promise<void> {
    return this.#replyPass.idle();
  }

  async close(): Promise<void> {
    this.#observation.detach();
    this.#listeners.clear();
    this.#replyPass.close();
    await this.#replyPass.idle();
  }

  #publish(publication: CommitPublication): void {
    const { seq, router } = this.#state;
    const patch: ProjectChange = {
      previousSeq: seq,
      seq: seq + 1,
      tickets: [],
      removedTicketIds: [],
      questions: [],
      today: [],
      timelines: [],
      results: [],
      routerTasks: false,
    };
    let { activity, runFailure, model, lastReplyAt } = router;
    for (const change of publication.changes) {
      if (
        change.type === "entry" &&
        change.value.conversationId === ROOT_CONVERSATION_ID &&
        AssistantEntry.is(change.value)
      ) {
        this.#options.onAssistantEntry?.(change.value);
        const at = visibleReplyTimestamp(change.value);
        if (at !== undefined) {
          lastReplyAt = Math.max(at, (lastReplyAt ?? 0) + 1);
          this.#pendingReplyAt = lastReplyAt;
          this.#replyPass.request();
        }
      }
      if (change.type !== "document") continue;
      const { kind, key } = change.record;
      if (change.kind === "retire") {
        if (kind === TicketDoc.definition.kind && key) patch.removedTicketIds.push(key);
        continue;
      }
      if (kind === TicketDoc.definition.kind) {
        const { ticket } = change.value as { ticket?: StoredTicket };
        if (ticket) patch.tickets.push(summarizeTicket(ticket));
      } else if (kind === RouterQuestionDoc.definition.kind) {
        patch.questions.push(change.value as RouterQuestion);
      } else if (kind === TodayDoc.definition.kind && key) {
        patch.today.push(summarizeTodayPage({ date: key, ...(change.value as TodayPageState) }));
      } else if (kind === TicketResultsDoc.definition.kind && key) {
        patch.results.push(key);
      } else if (kind === EventsDoc.definition.kind && key) {
        if (key.startsWith("ticket:")) patch.timelines.push(key.slice(7));
        if (key === "router") patch.routerTasks = true;
      } else if (change.conversationId === ROOT_CONVERSATION_ID) {
        if (kind === LiveDoc.definition.kind) {
          ({ activity, runFailure } = routerSummary(change.value as LiveState, undefined));
        } else if (kind === AgentDoc.definition.kind) {
          model = routerSummary(undefined, change.value as AgentState).model;
        }
      }
    }

    const next = {
      activity,
      ...(model && { model }),
      ...(runFailure && { runFailure }),
      ...(lastReplyAt !== undefined && { lastReplyAt }),
    };
    if (!deepEqualJson(router, next)) patch.router = next;
    if (
      !patch.router &&
      !patch.routerTasks &&
      !patch.tickets.length &&
      !patch.removedTicketIds.length &&
      !patch.today.length &&
      !patch.questions.length &&
      !patch.timelines.length &&
      !patch.results.length
    )
      return;
    const state = applyProjectChange(this.#state, patch);
    this.#state = state;
    for (const listener of this.#listeners) {
      queueMicrotask(() => {
        if (!this.#listeners.has(listener)) return;
        try {
          listener.change?.(patch, state);
        } catch (error) {
          this.#options.onError?.(error);
        }
      });
    }
  }
}
