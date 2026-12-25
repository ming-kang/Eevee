import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  type AgentState,
  AssistantEntry,
  type CommitObservation,
  type CommitPublication,
  type ConversationId,
  type EntryRecord,
  type Harness,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { TASK_RECORD_DOC_KIND } from "@eevee/agent";
import {
  applyProjectChange,
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  deepEqualJson,
  extractContentText,
  isClosedTicket,
  type ProjectChange,
  type ProjectId,
  type ProjectState,
  summarizeTicket,
  TicketId,
  type TicketWorkerActivity,
  type WorkerId,
} from "@eevee/protocol";
import {
  AgentInputQueueDoc,
  cloneRouterQuestion,
  type PendingAgentInput,
  ProjectIndexDoc,
  type ProjectIndexState,
  RouterQuestionDoc,
  type StoredRouterQuestion,
  type StoredTicket,
  type StoredWorker,
  TicketDoc,
  TicketIndexDoc,
  type TicketIndexState,
  WorkerRunDoc,
  type WorkerRunState,
} from "./docs.ts";
import { boardCounts, boardWindow, boundProjectView, loadProjectRows } from "./project-history.ts";
import { durablePass, type SerialPass } from "./serial-pass.ts";
import { listStoredTickets } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import {
  readRouterSummary,
  routerSummary,
  textSnippet,
  toTicket,
  workerActivityFromState,
} from "./views.ts";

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
  readonly #tickets = new Map<TicketId, StoredTicket>();
  readonly #workerRuns = new Map<ConversationId, WorkerRunState>();
  readonly #workerLive = new Map<ConversationId, LiveState>();
  #pendingQueue: readonly PendingAgentInput[] = [];
  #workers = new Map<ConversationId, { ticketId: TicketId; worker: StoredWorker }>();
  readonly #activities = new Map<ConversationId, TicketWorkerActivity>();
  readonly #taskStatuses = new Map<string, BackgroundTaskStatus>();

  private constructor(
    harness: Harness,
    initial: ProjectState,
    rows: Awaited<ReturnType<typeof loadProjectRows>>,
    stored: readonly StoredTicket[],
    runs: ReadonlyMap<ConversationId, WorkerRunState>,
    lives: ReadonlyMap<ConversationId, LiveState>,
    queue: readonly PendingAgentInput[],
    options: FeedOptions,
  ) {
    this.#window = rows.window;
    this.#state = boundProjectView(initial, this.#window);
    this.#options = options;
    for (const ticket of stored) this.#tickets.set(ticket.id, ticket);
    for (const [id, state] of runs) this.#workerRuns.set(id, state);
    for (const [id, live] of lives) this.#workerLive.set(id, live);
    this.#pendingQueue = queue;
    this.#reindexWorkers();
    for (const id of this.#workers.keys()) this.#refreshActivity(id);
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
    const [router, rows, stored] = await Promise.all([
      readRouterSummary(harness, context),
      loadProjectRows(harness, context),
      listStoredTickets(harness, context),
    ]);
    const runs = new Map<ConversationId, WorkerRunState>();
    const lives = new Map<ConversationId, LiveState>();
    const queue = await harness.snapshot(AgentInputQueueDoc, context);
    await Promise.all(
      stored.flatMap((ticket) =>
        ticket.workers.map(async (worker) => {
          const id = workerConversationId(worker.id);
          const [state, live] = await Promise.all([
            harness.snapshot(WorkerRunDoc, id, context),
            harness.snapshot(LiveDoc, id, context),
          ]);
          if (state) runs.set(id, state);
          if (live) lives.set(id, live);
        }),
      ),
    );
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
      stored,
      runs,
      lives,
      queue?.items ?? [],
      options,
    );
  }

  snapshot(): ProjectState {
    return structuredClone(this.#state);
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

  #reindexWorkers(): void {
    this.#workers = new Map();
    for (const ticket of this.#tickets.values())
      for (const worker of ticket.workers)
        this.#workers.set(workerConversationId(worker.id), { ticketId: ticket.id, worker });
    for (const id of this.#activities.keys())
      if (!this.#workers.has(id)) this.#activities.delete(id);
  }

  #refreshActivity(conversationId: ConversationId): boolean {
    const owner = this.#workers.get(conversationId);
    if (!owner) return false;
    const activity = workerActivityFromState(
      owner.worker,
      this.#workerLive.get(conversationId),
      this.#workerRuns.get(conversationId),
      this.#hasPending(conversationId),
    );
    if (this.#activities.get(conversationId) === activity) return false;
    this.#activities.set(conversationId, activity);
    return true;
  }

  #hasPending(conversationId: ConversationId): boolean {
    return this.#pendingQueue.some((item) => item.conversationId === conversationId);
  }

  #summarize(stored: StoredTicket) {
    const activities = new Map<WorkerId, TicketWorkerActivity>();
    for (const worker of stored.workers) {
      const activity = this.#activities.get(workerConversationId(worker.id));
      if (activity) activities.set(worker.id, activity);
    }
    return summarizeTicket(toTicket(stored, activities));
  }

  #publish(publication: CommitPublication): void {
    const { seq, router } = this.#state;
    const patch: ProjectChange = {
      previousSeq: seq,
      seq: seq + 1,
      tickets: [],
      removedTicketIds: [],
      questions: [],
      routerTasks: false,
    };
    const counts = { ...this.#state.counts };
    let { activity, runFailure, model, lastReplyAt, lastReply } = router;
    const touchedTickets = new Set<TicketId>();
    const touchedWorkers = new Set<ConversationId>();
    let indexChanged = false;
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
        if (kind === TicketDoc.definition.kind && key && TicketId.is(key)) {
          this.#tickets.delete(key);
          patch.removedTicketIds.push(key);
          touchedTickets.delete(key);
          indexChanged = true;
        } else if (kind === WorkerRunDoc.definition.kind && change.conversationId !== undefined) {
          this.#workerRuns.delete(change.conversationId);
          touchedWorkers.add(change.conversationId);
        } else if (kind === LiveDoc.definition.kind && change.conversationId !== undefined) {
          this.#workerLive.delete(change.conversationId);
          touchedWorkers.add(change.conversationId);
        } else if (kind === TASK_RECORD_DOC_KIND) {
          this.#taskStatuses.delete(`${change.conversationId}/${key}`);
        }
        continue;
      }
      if (kind === TicketDoc.definition.kind) {
        const { ticket } = change.value as { ticket?: StoredTicket };
        if (ticket) {
          this.#tickets.set(ticket.id, ticket);
          touchedTickets.add(ticket.id);
        } else if (key && TicketId.is(key)) {
          this.#tickets.delete(key);
          patch.removedTicketIds.push(key);
          touchedTickets.delete(key);
        }
        indexChanged = true;
      } else if (kind === WorkerRunDoc.definition.kind && change.conversationId !== undefined) {
        this.#workerRuns.set(change.conversationId, change.value as unknown as WorkerRunState);
        touchedWorkers.add(change.conversationId);
      } else if (
        kind === LiveDoc.definition.kind &&
        change.conversationId !== undefined &&
        change.conversationId !== ROOT_CONVERSATION_ID
      ) {
        this.#workerLive.set(change.conversationId, change.value as LiveState);
        touchedWorkers.add(change.conversationId);
      } else if (
        kind === TASK_RECORD_DOC_KIND &&
        change.conversationId !== undefined &&
        change.conversationId !== ROOT_CONVERSATION_ID
      ) {
        const { status } = change.value as BackgroundTaskRecord;
        const task = `${change.conversationId}/${key}`;
        const owner = this.#workers.get(change.conversationId);
        if (owner && this.#taskStatuses.get(task) !== status) touchedTickets.add(owner.ticketId);
        this.#taskStatuses.set(task, status);
      } else if (kind === AgentInputQueueDoc.definition.kind) {
        const previous = this.#pendingQueue;
        this.#pendingQueue = (change.value as { items: PendingAgentInput[] }).items;
        for (const item of [...previous, ...this.#pendingQueue])
          touchedWorkers.add(item.conversationId);
      } else if (kind === TicketIndexDoc.definition.kind) {
        const board = change.value as TicketIndexState;
        this.#window = boardWindow(board);
        Object.assign(counts, boardCounts(board));
      } else if (kind === ProjectIndexDoc.definition.kind) {
        const index = change.value as ProjectIndexState;
        counts.pendingQuestions = index.pendingQuestionIds.length;
        if (Number.isSafeInteger(index.lastQuestion) && index.lastQuestion >= 0)
          counts.totalQuestions = index.lastQuestion;
      } else if (kind === RouterQuestionDoc.definition.kind) {
        patch.questions.push(cloneRouterQuestion(change.value as StoredRouterQuestion));
      } else if (change.conversationId === ROOT_CONVERSATION_ID) {
        if (kind === LiveDoc.definition.kind) {
          ({ activity, runFailure } = routerSummary(change.value as LiveState, undefined));
        } else if (kind === AgentDoc.definition.kind) {
          model = routerSummary(undefined, change.value as AgentState).model;
        } else if (kind === TASK_RECORD_DOC_KIND) {
          patch.routerTasks = true;
        }
      }
    }

    if (indexChanged) {
      this.#reindexWorkers();
      for (const id of this.#workers.keys()) touchedWorkers.add(id);
    }
    for (const id of touchedWorkers) {
      const changed = this.#refreshActivity(id);
      const owner = this.#workers.get(id);
      if (changed && owner) touchedTickets.add(owner.ticketId);
    }
    for (const id of touchedTickets) {
      const stored = this.#tickets.get(id);
      if (stored && !patch.removedTicketIds.includes(id))
        patch.tickets.push(this.#summarize(stored));
    }
    const nextRouter = {
      activity,
      ...(model && { model }),
      ...(runFailure && { runFailure }),
      ...(lastReplyAt !== undefined && { lastReplyAt }),
      ...(lastReply !== undefined && { lastReply }),
    };
    if (!deepEqualJson(router, nextRouter)) patch.router = nextRouter;
    if (!deepEqualJson(counts, this.#state.counts)) patch.counts = counts;

    const candidate = applyProjectChange(this.#state, patch);
    const runningTickets = candidate.tickets.filter(
      (ticket) => !isClosedTicket(ticket) && ticket.activity === "running",
    ).length;
    if (counts.runningTickets !== runningTickets) {
      counts.runningTickets = runningTickets;
      patch.counts = counts;
    }
    if (
      !patch.counts &&
      !patch.router &&
      !patch.routerTasks &&
      !patch.tickets.length &&
      !patch.removedTicketIds.length &&
      !patch.questions.length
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
