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
  InboxDoc,
  type InboxState,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { isTaskActiveStatus, listConversationTasks, TASK_RECORD_DOC_KIND } from "@eevee/agent";
import {
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  deepEqualJson,
  FAILED_TASK_STATUSES,
  isClosedTicket,
  type ProjectId,
  type ProjectState,
  type QuestionId,
  type RouterQuestion,
  summarizeTicket,
  TicketId,
  type TicketSummary,
  type TicketWorkerActivity,
  type WorkerId,
} from "@eevee/protocol";
import {
  cloneRouterQuestion,
  ProjectIndexDoc,
  type ProjectIndexState,
  RouterQuestionDoc,
  type StoredRouterQuestion,
  type StoredTicket,
  type StoredWorker,
  TicketDoc,
  TicketIndexDoc,
  type TicketIndexState,
  WorkerWakeQueueDoc,
} from "./docs.ts";
import { boardCounts, boardWindow, boundProjectView, loadProjectRows } from "./project-history.ts";
import type { TaskCounts } from "./task-events.ts";
import { listStoredTickets } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import {
  inboxHasPendingInput,
  readRouterSummary,
  routerSummary,
  toTicket,
  visibleReply,
  workerActivityFromState,
} from "./views.ts";

type TrackerOptions = {
  readonly context?: Context;
  readonly onError?: (error: unknown) => void;
  readonly onAssistantEntry?: (entry: EntryRecord) => void;
  readonly readable?: (reply: string) => string;
};

function upsertRows<T>(
  rows: readonly T[],
  changed: readonly T[],
  removed: ReadonlySet<string>,
  key: (row: T) => string,
): T[] {
  const index = new Map(rows.map((row) => [key(row), row]));
  for (const id of removed) index.delete(id);
  for (const row of changed) index.set(key(row), row);
  return [...index.values()];
}

export class ProjectStateTracker {
  readonly #listeners = new Set<(state: ProjectState) => void>();
  readonly #observation: CommitObservation;
  readonly #options: TrackerOptions;
  #state: ProjectState;
  #window: ReturnType<typeof boardWindow>;
  readonly #tickets = new Map<TicketId, StoredTicket>();
  readonly #workerLive = new Map<ConversationId, LiveState>();
  readonly #inboxPending = new Set<ConversationId>();
  #waking = new Set<ConversationId>();
  #workers = new Map<ConversationId, { ticketId: TicketId; worker: StoredWorker }>();
  readonly #activities = new Map<ConversationId, TicketWorkerActivity>();
  readonly #taskStatuses = new Map<string, BackgroundTaskStatus>();
  readonly #taskCounts = new Map<ConversationId, TaskCounts>();

  private constructor(
    harness: Harness,
    initial: ProjectState,
    rows: Awaited<ReturnType<typeof loadProjectRows>>,
    stored: readonly StoredTicket[],
    lives: ReadonlyMap<ConversationId, LiveState>,
    inboxes: ReadonlyMap<ConversationId, InboxState>,
    initialTasks: readonly {
      conversationId: ConversationId;
      id: string;
      status: BackgroundTaskStatus;
    }[],
    waking: ReadonlySet<ConversationId>,
    options: TrackerOptions,
  ) {
    this.#window = rows.window;
    this.#state = boundProjectView(initial, this.#window);
    this.#options = options;
    for (const ticket of stored) this.#tickets.set(ticket.id, ticket);
    for (const [id, live] of lives) this.#workerLive.set(id, live);
    for (const task of initialTasks) this.#setTaskStatus(task.conversationId, task.id, task.status);
    for (const [id, inbox] of inboxes) if (inboxHasPendingInput(inbox)) this.#inboxPending.add(id);
    this.#waking = new Set(waking);
    this.#reindexWorkers();
    for (const id of this.#workers.keys()) this.#refreshActivity(id);
    this.#observation = harness.observeCommits({
      advance: (publication) => this.#publish(publication),
      end: () => {},
    });
  }

  static async open(harness: Harness, projectId: ProjectId, options: TrackerOptions = {}) {
    const context = options.context ?? BACKGROUND_CONTEXT;
    const [router, rows, stored] = await Promise.all([
      readRouterSummary(harness, context, options.readable),
      loadProjectRows(harness, context),
      listStoredTickets(harness, context),
    ]);
    const lives = new Map<ConversationId, LiveState>();
    const inboxes = new Map<ConversationId, InboxState>();
    const initialTasks: {
      conversationId: ConversationId;
      id: string;
      status: BackgroundTaskStatus;
    }[] = [];
    const wakeQueue = await harness.snapshot(WorkerWakeQueueDoc, context);
    await Promise.all(
      stored.flatMap((ticket) =>
        ticket.workers.map(async (worker) => {
          const id = workerConversationId(worker.id);
          const [live, inbox, tasks] = await Promise.all([
            harness.snapshot(LiveDoc, id, context),
            harness.snapshot(InboxDoc, id, context),
            listConversationTasks(harness, id, context),
          ]);
          if (live) lives.set(id, live);
          if (inbox) inboxes.set(id, inbox);
          for (const task of tasks)
            initialTasks.push({ conversationId: id, id: task.id, status: task.status });
        }),
      ),
    );
    return new ProjectStateTracker(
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
      lives,
      inboxes,
      initialTasks,
      new Set(wakeQueue?.items.map((item) => item.conversationId) ?? []),
      options,
    );
  }

  snapshot(): ProjectState {
    return this.#state;
  }

  subscribe(listener: (state: ProjectState) => void): () => void {
    this.#listeners.add(listener);
    this.#notifyOne(listener, this.#state);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  get active(): boolean {
    return false;
  }

  idle(): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.#observation.detach();
    this.#listeners.clear();
    return Promise.resolve();
  }

  #notifyOne(listener: (state: ProjectState) => void, state: ProjectState): void {
    try {
      listener(state);
    } catch (error) {
      this.#options.onError?.(error);
    }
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
      this.#hasPending(conversationId),
    );
    if (this.#activities.get(conversationId) === activity) return false;
    this.#activities.set(conversationId, activity);
    return true;
  }

  #hasPending(conversationId: ConversationId): boolean {
    return this.#inboxPending.has(conversationId) || this.#waking.has(conversationId);
  }

  #setTaskStatus(
    conversationId: ConversationId,
    key: string,
    status: BackgroundTaskStatus | undefined,
  ): boolean {
    const id = `${conversationId}/${key}`;
    const previous = this.#taskStatuses.get(id);
    if (previous === status) return false;
    const counts = this.#taskCounts.get(conversationId) ?? {
      activeTasks: 0,
      failedTasks: 0,
    };
    if (previous !== undefined) {
      if (isTaskActiveStatus(previous)) counts.activeTasks--;
      if (FAILED_TASK_STATUSES.has(previous)) counts.failedTasks--;
    }
    if (status !== undefined) {
      if (isTaskActiveStatus(status)) counts.activeTasks++;
      if (FAILED_TASK_STATUSES.has(status)) counts.failedTasks++;
      this.#taskStatuses.set(id, status);
    } else {
      this.#taskStatuses.delete(id);
    }
    this.#taskCounts.set(conversationId, counts);
    return true;
  }

  #summarize(stored: StoredTicket) {
    const activities = new Map<WorkerId, TicketWorkerActivity>();
    let activeTasks = 0;
    let failedTasks = 0;
    for (const worker of stored.workers) {
      const conversationId = workerConversationId(worker.id);
      const activity = this.#activities.get(conversationId);
      if (activity) activities.set(worker.id, activity);
      const counts = this.#taskCounts.get(conversationId);
      if (counts) {
        activeTasks += counts.activeTasks;
        failedTasks += counts.failedTasks;
      }
    }
    return summarizeTicket(toTicket(stored, activities, { activeTasks, failedTasks }));
  }

  #publish(publication: CommitPublication): void {
    const { router, counts: prevCounts } = this.#state;
    const counts = { ...prevCounts };
    let { activity, runFailure, model, lastReplyAt, lastReply } = router;
    const touchedTickets = new Set<TicketId>();
    const removedTicketIds = new Set<TicketId>();
    const touchedWorkers = new Set<ConversationId>();
    const changedQuestions = new Map<QuestionId, RouterQuestion>();
    let indexChanged = false;
    let windowChanged = false;
    let routerTasksChanged = false;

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
        }
      }
      if (change.type !== "document") continue;
      const { kind, key } = change.record;
      if (change.kind === "retire") {
        if (kind === TicketDoc.definition.kind && key && TicketId.is(key)) {
          this.#tickets.delete(key);
          removedTicketIds.add(key);
          touchedTickets.delete(key);
          indexChanged = true;
        } else if (kind === LiveDoc.definition.kind && change.conversationId !== undefined) {
          this.#workerLive.delete(change.conversationId);
          touchedWorkers.add(change.conversationId);
        } else if (kind === InboxDoc.definition.kind && change.conversationId !== undefined) {
          this.#inboxPending.delete(change.conversationId);
          touchedWorkers.add(change.conversationId);
        } else if (kind === TASK_RECORD_DOC_KIND && change.conversationId !== undefined) {
          if (this.#setTaskStatus(change.conversationId, String(key), undefined)) {
            const owner = this.#workers.get(change.conversationId);
            if (owner) touchedTickets.add(owner.ticketId);
          }
        }
        continue;
      }
      if (kind === TicketDoc.definition.kind) {
        const { ticket } = change.value as { ticket?: StoredTicket };
        if (ticket) {
          this.#tickets.set(ticket.id, ticket);
          removedTicketIds.delete(ticket.id);
          touchedTickets.add(ticket.id);
        } else if (key && TicketId.is(key)) {
          this.#tickets.delete(key);
          removedTicketIds.add(key);
          touchedTickets.delete(key);
        }
        indexChanged = true;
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
        if (this.#setTaskStatus(change.conversationId, String(key), status)) {
          const owner = this.#workers.get(change.conversationId);
          if (owner) touchedTickets.add(owner.ticketId);
        }
      } else if (kind === InboxDoc.definition.kind && change.conversationId !== undefined) {
        const inbox = change.value as InboxState;
        if (inboxHasPendingInput(inbox)) this.#inboxPending.add(change.conversationId);
        else this.#inboxPending.delete(change.conversationId);
        if (change.conversationId !== ROOT_CONVERSATION_ID)
          touchedWorkers.add(change.conversationId);
      } else if (kind === WorkerWakeQueueDoc.definition.kind) {
        const next = new Set(
          (change.value as { items: { conversationId: ConversationId }[] }).items.map(
            (item) => item.conversationId,
          ),
        );
        for (const id of [...this.#waking, ...next]) touchedWorkers.add(id);
        this.#waking = next;
      } else if (kind === TicketIndexDoc.definition.kind) {
        const board = change.value as TicketIndexState;
        this.#window = boardWindow(board);
        windowChanged = true;
        Object.assign(counts, boardCounts(board));
      } else if (kind === ProjectIndexDoc.definition.kind) {
        const index = change.value as ProjectIndexState;
        counts.pendingQuestions = index.pendingQuestionIds.length;
        if (Number.isSafeInteger(index.lastQuestion) && index.lastQuestion >= 0)
          counts.totalQuestions = index.lastQuestion;
      } else if (kind === RouterQuestionDoc.definition.kind) {
        const question = cloneRouterQuestion(change.value as StoredRouterQuestion);
        changedQuestions.set(question.id, question);
      } else if (change.conversationId === ROOT_CONVERSATION_ID) {
        if (kind === LiveDoc.definition.kind) {
          ({ activity, runFailure } = routerSummary(change.value as LiveState, undefined));
        } else if (kind === AgentDoc.definition.kind) {
          model = routerSummary(undefined, change.value as AgentState).model;
        } else if (kind === TASK_RECORD_DOC_KIND) {
          routerTasksChanged = true;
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

    const changedTicketRows: TicketSummary[] = [];
    for (const id of touchedTickets) {
      const stored = this.#tickets.get(id);
      if (stored && !removedTicketIds.has(id)) changedTicketRows.push(this.#summarize(stored));
    }
    const tickets =
      changedTicketRows.length || removedTicketIds.size
        ? upsertRows(this.#state.tickets, changedTicketRows, removedTicketIds, (t) => t.id)
        : this.#state.tickets;
    const runningTickets = tickets.filter(
      (ticket) => !isClosedTicket(ticket) && ticket.activity === "running",
    ).length;
    if (counts.runningTickets !== runningTickets) counts.runningTickets = runningTickets;
    const nextCounts = deepEqualJson(counts, prevCounts) ? prevCounts : counts;
    const questions = changedQuestions.size
      ? upsertRows(
          this.#state.questions,
          [...changedQuestions.values()],
          new Set(),
          (question) => question.id,
        )
      : this.#state.questions;
    const candidateRouter = {
      activity,
      ...(model && { model }),
      ...(runFailure && { runFailure }),
      ...(lastReplyAt !== undefined && { lastReplyAt }),
      ...(lastReply !== undefined && { lastReply }),
    };
    const nextRouter = deepEqualJson(router, candidateRouter) ? router : candidateRouter;

    if (
      tickets === this.#state.tickets &&
      questions === this.#state.questions &&
      nextCounts === prevCounts &&
      nextRouter === router &&
      !windowChanged &&
      !routerTasksChanged
    )
      return;

    this.#state = boundProjectView(
      {
        ...this.#state,
        seq: this.#state.seq + 1,
        router: nextRouter,
        counts: nextCounts,
        tickets,
        questions,
      },
      this.#window,
    );
    for (const listener of [...this.#listeners]) this.#notifyOne(listener, this.#state);
  }
}
