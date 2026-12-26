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
import {
  isOwnedBackgroundShellTask,
  observeShellTaskSettlement,
  reconcileShellTaskCounts,
  ShellTaskCountsDoc,
  type ShellTaskCountsDocValue,
  shellTaskCountsOf,
} from "@eevee/agent";
import {
  deepEqualJson,
  isClosedTicket,
  type ProjectCounts,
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
  type AgentRunFacts,
  agentRunFactsOf,
  inboxHasPendingInput,
  scheduledAgents,
} from "./agent-state.ts";
import {
  type AgentSchedule,
  AgentScheduleDoc,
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
} from "./docs.ts";
import { boardCounts, boardWindow, boundProjectView, loadProjectRows } from "./project-history.ts";
import type { TaskCounts } from "./task-events.ts";
import { indexedTicketIds, readTicketsById } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import {
  readRouterSummary,
  routerModel,
  routerRunStatus,
  toTicket,
  visibleReply,
  workerActivity,
} from "./views.ts";

type TrackerOptions = {
  readonly context?: Context;
  readonly onError?: (error: unknown) => void;
  readonly onAssistantEntry?: (entry: EntryRecord) => void;
  readonly readable?: (reply: string) => string;
};

function countRunningTickets(tickets: readonly TicketSummary[]): number {
  return tickets.filter((ticket) => !isClosedTicket(ticket) && ticket.activity === "running")
    .length;
}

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
  readonly #taskSettlement: CommitObservation;
  readonly #workerRuns: Map<ConversationId, AgentRunFacts>;
  readonly #inboxPending: Set<ConversationId>;
  #scheduled: Set<ConversationId>;
  #workers = new Map<ConversationId, { ticketId: TicketId; worker: StoredWorker }>();
  readonly #activities = new Map<ConversationId, TicketWorkerActivity>();
  readonly #taskCounts: Map<ConversationId, TaskCounts>;

  private constructor(
    harness: Harness,
    initial: {
      projectId: ProjectId;
      router: ProjectState["router"];
      rows: Awaited<ReturnType<typeof loadProjectRows>>;
    },
    stored: readonly StoredTicket[],
    runs: Map<ConversationId, AgentRunFacts>,
    inboxPending: Set<ConversationId>,
    taskCounts: Map<ConversationId, TaskCounts>,
    scheduled: Set<ConversationId>,
    options: TrackerOptions,
  ) {
    const { rows } = initial;
    this.#window = rows.window;
    this.#options = options;
    this.#workerRuns = runs;
    this.#inboxPending = inboxPending;
    this.#scheduled = scheduled;
    for (const ticket of stored) this.#tickets.set(ticket.id, ticket);
    this.#taskCounts = taskCounts;
    this.#reindexWorkers();
    for (const id of this.#workers.keys()) this.#refreshActivity(id);
    const tickets = rows.ticketIds.flatMap((id) => {
      const storedTicket = this.#tickets.get(id);
      return storedTicket ? [this.#summarize(storedTicket)] : [];
    });
    const counts: ProjectCounts = {
      ...rows.counts,
      runningTickets: countRunningTickets(tickets),
    };
    this.#state = boundProjectView(
      {
        projectId: initial.projectId,
        seq: 0,
        router: initial.router,
        counts,
        tickets,
        questions: rows.questions,
      },
      this.#window,
    );
    this.#taskSettlement = observeShellTaskSettlement(harness, options);
    this.#observation = harness.observeCommits({
      advance: (publication) => this.#publish(publication),
      end: () => {},
    });
  }

  static async open(harness: Harness, projectId: ProjectId, options: TrackerOptions = {}) {
    const context = options.context ?? BACKGROUND_CONTEXT;
    const [router, boardSnapshot, schedule, routerTaskCounts] = await Promise.all([
      readRouterSummary(harness, context, options.readable),
      harness.snapshot(TicketIndexDoc, context),
      harness.snapshot(AgentScheduleDoc, context),
      harness.snapshot(ShellTaskCountsDoc, ROOT_CONVERSATION_ID, context),
    ]);
    const board = boardSnapshot ?? TicketIndexDoc.definition.initial();
    const stored = await readTicketsById(harness, indexedTicketIds(board), context);
    const runs = new Map<ConversationId, AgentRunFacts>();
    const inboxPending = new Set<ConversationId>();
    const taskCounts = new Map<ConversationId, TaskCounts>();
    const stale: ConversationId[] = [];
    if ((routerTaskCounts?.activeTaskIds.length ?? 0) > 0) stale.push(ROOT_CONVERSATION_ID);
    await Promise.all(
      stored.flatMap((ticket) =>
        ticket.workers.map(async (worker) => {
          const id = workerConversationId(worker.id);
          const [live, inbox, counts] = await Promise.all([
            worker.closedAt === undefined ? harness.snapshot(LiveDoc, id, context) : undefined,
            worker.closedAt === undefined ? harness.snapshot(InboxDoc, id, context) : undefined,
            harness.snapshot(ShellTaskCountsDoc, id, context),
          ]);
          if (live?.run) runs.set(id, agentRunFactsOf(live));
          if (inboxHasPendingInput(inbox)) inboxPending.add(id);
          taskCounts.set(id, shellTaskCountsOf(counts));
          if (counts && counts.activeTaskIds.length > 0) stale.push(id);
        }),
      ),
    );
    for (const [id, counts] of await reconcileShellTaskCounts(harness, stale, context))
      if (id !== ROOT_CONVERSATION_ID) taskCounts.set(id, counts);
    const rows = await loadProjectRows(harness, context, board);
    return new ProjectStateTracker(
      harness,
      { projectId, router, rows },
      stored,
      runs,
      inboxPending,
      taskCounts,
      scheduledAgents(schedule),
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

  close(): void {
    this.#observation.detach();
    this.#taskSettlement.detach();
    this.#listeners.clear();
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
    const activity = workerActivity(
      owner.worker,
      this.#workerRuns.get(conversationId),
      this.#scheduled.has(conversationId) || this.#inboxPending.has(conversationId),
    );
    if (this.#activities.get(conversationId) === activity) return false;
    this.#activities.set(conversationId, activity);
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
      if (change.type === "task") {
        const task = change.value;
        if (isOwnedBackgroundShellTask(task, task.conversationId, task.id)) {
          if (task.conversationId === ROOT_CONVERSATION_ID) {
            routerTasksChanged = true;
          } else {
            const owner = this.#workers.get(task.conversationId);
            if (owner) touchedTickets.add(owner.ticketId);
          }
        }
        continue;
      }
      if (change.type !== "document") continue;
      const { kind, key } = change.record;
      const id = change.conversationId;
      const value = change.kind === "retire" ? undefined : change.value;
      if (kind === LiveDoc.definition.kind && id !== undefined) {
        const live = value as LiveState | undefined;
        if (id === ROOT_CONVERSATION_ID) {
          ({ activity, runFailure } = routerRunStatus(live));
        } else {
          if (live?.run) this.#workerRuns.set(id, agentRunFactsOf(live));
          else this.#workerRuns.delete(id);
          touchedWorkers.add(id);
        }
      } else if (kind === AgentDoc.definition.kind && id === ROOT_CONVERSATION_ID) {
        model = routerModel(value as AgentState | undefined);
      } else if (
        kind === InboxDoc.definition.kind &&
        id !== undefined &&
        id !== ROOT_CONVERSATION_ID
      ) {
        if (inboxHasPendingInput(value as InboxState | undefined)) this.#inboxPending.add(id);
        else this.#inboxPending.delete(id);
        touchedWorkers.add(id);
      } else if (kind === AgentScheduleDoc.definition.kind) {
        const next = scheduledAgents(value as AgentSchedule | undefined);
        for (const worker of this.#scheduled) if (!next.has(worker)) touchedWorkers.add(worker);
        for (const worker of next) if (!this.#scheduled.has(worker)) touchedWorkers.add(worker);
        this.#scheduled = next;
      } else if (kind === ShellTaskCountsDoc.definition.kind && id !== undefined) {
        if (id === ROOT_CONVERSATION_ID) {
          routerTasksChanged = true;
          continue;
        }
        const next = shellTaskCountsOf(value as ShellTaskCountsDocValue | undefined);
        const previous = this.#taskCounts.get(id);
        if (
          previous?.activeTasks !== next.activeTasks ||
          previous?.failedTasks !== next.failedTasks
        ) {
          this.#taskCounts.set(id, next);
          const owner = this.#workers.get(id);
          if (owner) touchedTickets.add(owner.ticketId);
        }
      } else if (kind === TicketDoc.definition.kind) {
        const ticket = (value as { ticket?: StoredTicket } | undefined)?.ticket;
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
      } else if (change.kind === "retire") {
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
    const runningTickets = countRunningTickets(tickets);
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
