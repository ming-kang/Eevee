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
  type ProjectId,
  type ProjectState,
  type RouterQuestion,
  TicketId,
} from "@eevee/protocol";
import {
  ProjectIndexDoc,
  type ProjectIndexState,
  RouterQuestionDoc,
  type StoredTicket,
  TicketDoc,
  TicketIndexDoc,
  type TicketIndexState,
  WorkQueueDoc,
} from "./docs.ts";
import { EventsDoc } from "./events.ts";
import {
  boardCounts,
  boardWindow,
  boundProjectView,
  fitProjectView,
  loadProjectRows,
  questionRow,
  ticketRow,
} from "./project-history.ts";
import { durablePass, type SerialPass } from "./serial-pass.ts";
import { TicketResultsDoc } from "./ticket-results.ts";
import { readRouterSummary, routerSummary, textSnippet } from "./views.ts";

export type ProjectEventListener = {
  readonly change?: (change: ProjectChange, state: ProjectState) => void;
};

type FeedOptions = {
  readonly context?: Context;
  readonly onError?: (error: unknown) => void;
  readonly onAssistantEntry?: (entry: EntryRecord) => void;
  readonly readable?: (reply: string) => string;
};

function visibleReply(
  entry: EntryRecord,
  readable: FeedOptions["readable"] = (text) => text,
): { at: number; text: string } | undefined {
  let reply: { at: number; text: string } | undefined;
  for (const message of entry.model ?? []) {
    if (
      message.role !== "assistant" ||
      message.stopReason === "toolUse" ||
      message.stopReason === "error" ||
      message.stopReason === "aborted"
    ) {
      continue;
    }
    const text = extractContentText(message.content);
    if (!text.trim()) continue;
    const at = typeof message.timestamp === "number" ? message.timestamp : Date.now();
    reply = { at: Math.max(reply?.at ?? 0, at), text: textSnippet(readable(text)) };
  }
  return reply;
}

export class ProjectEventFeed {
  readonly #listeners = new Set<ProjectEventListener>();
  readonly #observation: CommitObservation;
  readonly #replyPass: SerialPass;
  readonly #options: FeedOptions;
  #state: ProjectState;
  #window: ReturnType<typeof boardWindow>;
  #pendingReply = { at: 0, text: "" };

  private constructor(
    harness: Harness,
    initial: ProjectState,
    rows: Awaited<ReturnType<typeof loadProjectRows>>,
    options: FeedOptions,
  ) {
    this.#window = rows.window;
    this.#state = boundProjectView(initial, this.#window);
    this.#options = options;
    const context = options.context ?? BACKGROUND_CONTEXT;
    this.#replyPass = durablePass(async () => {
      const { at, text } = this.#pendingReply;
      await harness.commit(async (tx) => {
        const index = await tx.doc(ProjectIndexDoc);
        if (at < (index.lastRouterReplyAt ?? 0)) return;
        index.lastRouterReplyAt = at;
        index.lastRouterReply = text;
      }, context);
    }, options);
    this.#observation = harness.observeCommits({
      advance: (publication) => this.#publish(publication),
      end: () => this.#replyPass.close(),
    });
  }

  static async open(harness: Harness, projectId: ProjectId, options: FeedOptions = {}) {
    const context = options.context ?? BACKGROUND_CONTEXT;
    const [router, rows] = await Promise.all([
      readRouterSummary(harness, context),
      loadProjectRows(harness, context),
    ]);
    return new ProjectEventFeed(
      harness,
      {
        projectId,
        seq: 0,
        router,
        counts: rows.counts,
        ...rows.page,
      },
      rows,
      options,
    );
  }

  snapshot(): ProjectState {
    return structuredClone(fitProjectView(this.#state));
  }

  subscribe(listener: ProjectEventListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get active(): boolean {
    return this.#replyPass.active;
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
      timelines: [],
      results: [],
      routerTasks: false,
    };
    const counts = { ...this.#state.counts };
    let { activity, runFailure, model, lastReplyAt, lastReply } = router;
    for (const change of publication.changes) {
      if (
        change.type === "entry" &&
        change.value.conversationId === ROOT_CONVERSATION_ID &&
        AssistantEntry.is(change.value)
      ) {
        this.#options.onAssistantEntry?.(change.value);
        const visible = visibleReply(change.value, this.#options.readable);
        if (visible) {
          lastReplyAt = Math.max(visible.at, (lastReplyAt ?? 0) + 1);
          lastReply = visible.text;
          this.#pendingReply = { at: lastReplyAt, text: lastReply };
          this.#replyPass.request();
        }
      }
      if (change.type !== "document") continue;
      const { kind, key } = change.record;
      if (change.kind === "retire") {
        if (kind === TicketDoc.definition.kind && key && TicketId.is(key))
          patch.removedTicketIds.push(key);
        continue;
      }
      if (kind === TicketDoc.definition.kind) {
        const { ticket } = change.value as { ticket?: StoredTicket };
        if (ticket) patch.tickets.push(ticketRow(ticket));
      } else if (kind === TicketIndexDoc.definition.kind) {
        const board = change.value as TicketIndexState;
        this.#window = boardWindow(board);
        Object.assign(counts, boardCounts(board));
      } else if (kind === ProjectIndexDoc.definition.kind) {
        const index = change.value as ProjectIndexState;
        counts.pendingQuestions = index.pendingQuestionIds.length;
        if (Number.isSafeInteger(index.lastQuestion) && index.lastQuestion >= 0)
          counts.totalQuestions = index.lastQuestion;
      } else if (kind === WorkQueueDoc.definition.kind) {
        counts.runningTickets = (change.value as { ticketIds: TicketId[] }).ticketIds.length;
      } else if (kind === RouterQuestionDoc.definition.kind) {
        patch.questions.push(questionRow(change.value as RouterQuestion));
      } else if (kind === TicketResultsDoc.definition.kind && key && TicketId.is(key)) {
        patch.results.push(key);
      } else if (kind === EventsDoc.definition.kind && key) {
        if (key.startsWith("ticket:")) {
          const ticketId = key.slice(7);
          if (TicketId.is(ticketId)) patch.timelines.push(ticketId);
        }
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
      ...(lastReply !== undefined && { lastReply }),
    };
    if (!deepEqualJson(router, next)) patch.router = next;
    if (!deepEqualJson(counts, this.#state.counts)) patch.counts = counts;
    if (
      !patch.counts &&
      !patch.router &&
      !patch.routerTasks &&
      !patch.tickets.length &&
      !patch.removedTicketIds.length &&
      !patch.questions.length &&
      !patch.timelines.length &&
      !patch.results.length
    )
      return;
    const updated = applyProjectChange(this.#state, patch);
    const state =
      patch.tickets.length || patch.removedTicketIds.length || patch.questions.length
        ? boundProjectView(updated, this.#window)
        : updated;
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
