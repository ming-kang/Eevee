import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  type AgentState,
  AssistantEntry,
  type CommitObservation,
  type CommitPublication,
  type ConversationId,
  type Harness,
  InboxDoc,
  type InboxState,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import {
  isOwnedBackgroundShellTask,
  reconcileShellTaskCounts,
  ShellTaskCountsDoc,
  type ShellTaskCountsDocValue,
  shellTaskCountsOf,
} from "@eevee/agent";
import {
  deepEqualJson,
  isClosedTicket,
  type ProjectId,
  type ProjectState,
  QuestionId,
  type RouterQuestion,
  summarizeTicket,
  TicketId,
  type TicketSummary,
  type TicketWorkerActivity,
  type WorkerId,
} from "@eevee/protocol";
import { type AgentRunFacts, agentRunFactsOf, scheduledAgents } from "./agent-state.ts";
import {
  type AgentSchedule,
  AgentScheduleDoc,
  cloneRouterQuestion,
  NoticeEntry,
  ProjectIndexDoc,
  type ProjectIndexState,
  RouterDispatchEntry,
  RouterQuestionDoc,
  type StoredRouterQuestion,
  type StoredTicket,
  type StoredWorker,
  TicketDoc,
  TicketIndexDoc,
  type TicketIndexState,
  type TicketRecord,
  WorkerRunDoc,
  type WorkerRunState,
} from "./docs.ts";
import {
  boardCounts,
  boardWindow,
  boundProjectView,
  loadProjectRows,
  waitingTicketIds,
} from "./project-history.ts";
import type { ProjectFiles } from "./router-files.ts";
import type { TaskCounts } from "./task-events.ts";
import { queuedWorkerMessage } from "./ticket-messages.ts";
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
  readonly files?: ProjectFiles;
  readonly readable?: (reply: string) => string;
};

type RunEntry = {
  readonly ticketId?: TicketId;
  readonly worker?: StoredWorker;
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
  if (changed.length === 0 && removed.size === 0) return rows as T[];
  const index = new Map(rows.map((row) => [key(row), row]));
  for (const id of removed) index.delete(id);
  for (const row of changed) index.set(key(row), row);
  return [...index.values()];
}

function sameRefs<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function runEntryOf(state: WorkerRunState | undefined): RunEntry | undefined {
  if (!state) return undefined;
  return {
    ...(state.ticketId !== undefined && TicketId.is(state.ticketId)
      ? { ticketId: state.ticketId }
      : {}),
    ...(state.worker !== undefined ? { worker: state.worker } : {}),
  };
}

export class ProjectStateTracker {
  readonly #listeners = new Set<(state: ProjectState) => void>();
  readonly #observation: CommitObservation;
  readonly #options: TrackerOptions;
  #state: ProjectState;
  #window: ReturnType<typeof boardWindow>;
  #closed = false;
  readonly #records = new Map<TicketId, TicketRecord>();
  readonly #sources = new Map<TicketId, { content: string }>();
  readonly #runs = new Map<ConversationId, RunEntry>();
  readonly #workerRuns: Map<ConversationId, AgentRunFacts>;
  readonly #taskCounts: Map<ConversationId, TaskCounts>;
  #scheduled: Set<ConversationId>;
  readonly #activities = new Map<ConversationId, TicketWorkerActivity>();

  private constructor(
    harness: Harness,
    initial: {
      projectId: ProjectId;
      router: ProjectState["router"];
      rows: Awaited<ReturnType<typeof loadProjectRows>>;
      schedule: AgentSchedule | undefined;
      runs: Map<ConversationId, AgentRunFacts>;
      taskCounts: Map<ConversationId, TaskCounts>;
    },
    stored: readonly StoredTicket[],
    options: TrackerOptions,
  ) {
    this.#options = options;
    this.#window = initial.rows.window;
    this.#workerRuns = initial.runs;
    this.#taskCounts = initial.taskCounts;
    this.#scheduled = scheduledAgents(initial.schedule);

    for (const item of stored) {
      const { workers, ...record } = item;
      this.#records.set(record.id, record);
      for (const worker of workers)
        this.#runs.set(workerConversationId(worker.id), {
          ticketId: record.id,
          worker,
        });
    }
    for (const conversationId of this.#runs.keys()) this.#refreshActivity(conversationId);

    const tickets = initial.rows.ticketIds.flatMap((id) => {
      const row = this.#summarize(id);
      return row ? [row] : [];
    });
    const bounded = boundProjectView(
      {
        projectId: initial.projectId,
        seq: 0,
        router: initial.router,
        counts: {
          ...initial.rows.counts,
          runningTickets: countRunningTickets(tickets),
        },
        tickets,
        questions: initial.rows.questions,
      },
      this.#window,
    );
    this.#state = {
      ...bounded,
      revisions: {
        routerTasks: 0,
        projectTasks: 0,
        taskOwners: 0,
        tickets: Object.fromEntries(bounded.tickets.map(({ id }) => [id, 0])),
      },
    };
    this.#observation = harness.observeCommits({
      advance: (publication) => {
        if (!this.#closed) this.#publish(publication);
      },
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
    const taskCounts = new Map<ConversationId, TaskCounts>();
    const stale: ConversationId[] = [];
    if ((routerTaskCounts?.activeTaskIds.length ?? 0) > 0) stale.push(ROOT_CONVERSATION_ID);
    await Promise.all(
      stored.flatMap((ticket) =>
        ticket.workers.map(async (worker) => {
          const id = workerConversationId(worker.id);
          const [live, counts] = await Promise.all([
            worker.closedAt === undefined ? harness.snapshot(LiveDoc, id, context) : undefined,
            harness.snapshot(ShellTaskCountsDoc, id, context),
          ]);
          if (live) runs.set(id, agentRunFactsOf(live));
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
      { projectId, router, rows, schedule, runs, taskCounts },
      stored,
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
    this.#closed = true;
    this.#observation.detach();
    this.#listeners.clear();
  }

  #notifyOne(listener: (state: ProjectState) => void, state: ProjectState): void {
    try {
      listener(state);
    } catch (error) {
      this.#options.onError?.(error);
    }
  }

  #refreshActivity(conversationId: ConversationId): boolean {
    const worker = this.#runs.get(conversationId)?.worker;
    if (!worker) return this.#activities.delete(conversationId);
    const activity = workerActivity(
      worker,
      this.#workerRuns.get(conversationId),
      this.#scheduled.has(conversationId),
    );
    if (this.#activities.get(conversationId) === activity) return false;
    this.#activities.set(conversationId, activity);
    return true;
  }

  #workersOf(record: TicketRecord): StoredWorker[] {
    const workers: StoredWorker[] = [];
    for (const workerId of record.workerIds ?? []) {
      const run = this.#runs.get(workerConversationId(workerId));
      if (run?.ticketId === record.id && run.worker?.id === workerId) workers.push(run.worker);
    }
    return workers;
  }

  #summarize(ticketId: TicketId): TicketSummary | undefined {
    const record = this.#records.get(ticketId);
    if (!record) return undefined;
    let source = this.#sources.get(ticketId);
    if (!source || source.content !== record.content) {
      source = { content: record.content };
      this.#sources.set(ticketId, source);
    }
    const workers = this.#workersOf(record);
    const activities = new Map<WorkerId, TicketWorkerActivity>();
    let activeTasks = 0;
    let failedTasks = 0;
    for (const worker of workers) {
      const conversationId = workerConversationId(worker.id);
      const activity = this.#activities.get(conversationId);
      if (activity) activities.set(worker.id, activity);
      const counts = this.#taskCounts.get(conversationId);
      if (counts) {
        activeTasks += counts.activeTasks;
        failedTasks += counts.failedTasks;
      }
    }
    const stored: StoredTicket = { ...record, workers };
    return summarizeTicket(toTicket(stored, activities, { activeTasks, failedTasks }), { source });
  }

  #publish(publication: CommitPublication): void {
    const prevState = this.#state;
    const counts = { ...prevState.counts };
    let { activity, runFailure, model, lastReplyAt, lastReply } = prevState.router;
    const dirtyTickets = new Set<TicketId>();
    const forceTickets = new Set<TicketId>();
    const removedTickets = new Set<TicketId>();
    const touchedWorkers = new Set<ConversationId>();
    const changedQuestions = new Map<QuestionId, RouterQuestion>();
    let windowChanged = false;
    let routerTasksChanged = false;
    let projectTasksChanged = false;
    let taskOwnersChanged = false;

    for (const change of publication.changes) {
      if (change.type === "submission") this.#options.files?.captureSubmission(change.value);
      if (change.type === "entry") {
        this.#options.files?.capture(change.value);
        if (change.value.conversationId !== ROOT_CONVERSATION_ID) continue;
        const entry = change.value;
        if (RouterDispatchEntry.is(entry)) forceTickets.add(entry.data.ticketId);
        if (NoticeEntry.is(entry) && entry.data?.type === "ticket_message")
          forceTickets.add(entry.data.ticketId);
        if (!AssistantEntry.is(entry)) continue;
        const visible = visibleReply(entry, this.#options.readable);
        if (visible) {
          lastReplyAt = Math.max(visible.at, (lastReplyAt ?? 0) + 1);
          lastReply = visible.text;
        }
        continue;
      }
      if (change.type === "task") {
        const task = change.value;
        if (isOwnedBackgroundShellTask(task, task.conversationId, task.id)) {
          projectTasksChanged = true;
          if (task.conversationId === ROOT_CONVERSATION_ID) {
            routerTasksChanged = true;
          } else {
            const ticketId = this.#runs.get(task.conversationId)?.ticketId;
            if (ticketId !== undefined) {
              dirtyTickets.add(ticketId);
              forceTickets.add(ticketId);
            }
          }
        }
        continue;
      }
      if (change.type !== "document") continue;
      const { kind, key } = change.record;
      const id = change.conversationId;
      const value = change.kind === "change" ? change.value : undefined;

      if (kind === InboxDoc.definition.kind && id === ROOT_CONVERSATION_ID) {
        const inbox = value as InboxState | undefined;
        if (!inbox?.items.length) continue;
        const queued = new Set(
          publication.changes.flatMap((event) =>
            event.type === "submission" && event.value.status === "queued" ? [event.value.id] : [],
          ),
        );
        for (const item of inbox.items) {
          if (!queued.has(item.id)) continue;
          const message = queuedWorkerMessage(item);
          if (message) forceTickets.add(message.ticketId);
        }
      } else if (kind === LiveDoc.definition.kind && id !== undefined) {
        const live = value as LiveState | undefined;
        if (id === ROOT_CONVERSATION_ID) {
          ({ activity, runFailure } = routerRunStatus(live));
        } else {
          if (live) this.#workerRuns.set(id, agentRunFactsOf(live));
          else this.#workerRuns.delete(id);
          touchedWorkers.add(id);
        }
      } else if (kind === AgentDoc.definition.kind && id === ROOT_CONVERSATION_ID) {
        model = routerModel(value as AgentState | undefined);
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
        this.#taskCounts.set(id, next);
        if (
          previous?.activeTasks !== next.activeTasks ||
          previous?.failedTasks !== next.failedTasks
        ) {
          const ticketId = this.#runs.get(id)?.ticketId;
          if (ticketId !== undefined) dirtyTickets.add(ticketId);
        }
      } else if (kind === WorkerRunDoc.definition.kind && id !== undefined) {
        const previous = this.#runs.get(id);
        const oldTicketId = previous?.ticketId;
        if (change.kind === "retire") this.#runs.delete(id);
        else {
          const run = runEntryOf(value as WorkerRunState | undefined);
          if (run?.ticketId && run.worker?.reply?.entryId !== previous?.worker?.reply?.entryId)
            forceTickets.add(run.ticketId);
          if (run) this.#runs.set(id, run);
          else this.#runs.delete(id);
        }
        const newTicketId = this.#runs.get(id)?.ticketId;
        if (oldTicketId && oldTicketId !== newTicketId) {
          projectTasksChanged = true;
          taskOwnersChanged = true;
        }
        if (oldTicketId !== undefined) dirtyTickets.add(oldTicketId);
        if (newTicketId !== undefined) dirtyTickets.add(newTicketId);
        touchedWorkers.add(id);
      } else if (kind === TicketDoc.definition.kind) {
        const record = (value as { ticket?: TicketRecord } | undefined)?.ticket;
        if (
          change.kind === "change" &&
          record &&
          TicketId.is(record.id) &&
          typeof record.content === "string"
        ) {
          const previous = this.#records.get(record.id);
          if (previous?.revision !== record.revision)
            this.#options.files?.captureTicket(record, previous);
          this.#records.set(record.id, record);
          removedTickets.delete(record.id);
          dirtyTickets.add(record.id);
        } else {
          const ticketId =
            record && TicketId.is(record.id)
              ? record.id
              : key !== undefined && TicketId.is(key)
                ? key
                : undefined;
          if (ticketId !== undefined) {
            this.#records.delete(ticketId);
            this.#sources.delete(ticketId);
            removedTickets.add(ticketId);
            dirtyTickets.delete(ticketId);
          }
        }
      } else if (kind === TicketIndexDoc.definition.kind) {
        const board = value as TicketIndexState | undefined;
        if (board && Array.isArray(board.openIds) && Array.isArray(board.closedIds)) {
          this.#window = boardWindow(board);
          Object.assign(counts, boardCounts(board));
          windowChanged = true;
        }
      } else if (kind === ProjectIndexDoc.definition.kind) {
        const index = value as ProjectIndexState | undefined;
        if (index) {
          counts.pendingQuestions = index.pendingQuestionIds.length;
          if (Number.isSafeInteger(index.lastQuestion) && index.lastQuestion >= 0)
            counts.totalQuestions = index.lastQuestion;
        }
      } else if (kind === RouterQuestionDoc.definition.kind && change.kind === "change") {
        const question = value as StoredRouterQuestion | undefined;
        if (question && QuestionId.is(question.id)) {
          const existing =
            changedQuestions.get(question.id) ??
            prevState.questions.find((item) => item.id === question.id);
          if (!existing || !deepEqualJson(existing, question)) {
            changedQuestions.set(question.id, cloneRouterQuestion(question));
          }
        }
      }
    }

    for (const id of touchedWorkers) {
      if (!this.#refreshActivity(id)) continue;
      const ticketId = this.#runs.get(id)?.ticketId;
      if (ticketId !== undefined) dirtyTickets.add(ticketId);
    }

    const candidateRouter = {
      activity,
      ...(model && { model }),
      ...(runFailure && { runFailure }),
      ...(lastReplyAt !== undefined && { lastReplyAt }),
      ...(lastReply !== undefined && { lastReply }),
    };
    const nextRouter = deepEqualJson(prevState.router, candidateRouter)
      ? prevState.router
      : candidateRouter;
    const questions = changedQuestions.size
      ? upsertRows(
          prevState.questions,
          [...changedQuestions.values()],
          new Set(),
          (question) => question.id,
        )
      : prevState.questions;
    const questionsChanged = !sameRefs(questions, prevState.questions);

    if (
      dirtyTickets.size === 0 &&
      forceTickets.size === 0 &&
      removedTickets.size === 0 &&
      !windowChanged &&
      !questionsChanged &&
      nextRouter === prevState.router &&
      !routerTasksChanged &&
      !projectTasksChanged &&
      deepEqualJson(counts, prevState.counts)
    )
      return;

    const changedRowIds = new Set<TicketId>();
    let tickets: TicketSummary[];
    if (windowChanged || questionsChanged) {
      const prevRows = new Map(prevState.tickets.map((row) => [row.id, row]));
      const visibleIds = [
        ...new Set<TicketId>([
          ...this.#window.open,
          ...this.#window.recent,
          ...waitingTicketIds(questions),
        ]),
      ].sort((a, b) => TicketId.number(a) - TicketId.number(b));
      tickets = [];
      for (const id of visibleIds) {
        const prevRow = prevRows.get(id);
        const computed = prevRow && !dirtyTickets.has(id) ? prevRow : this.#summarize(id);
        if (!computed) continue;
        const row = prevRow && deepEqualJson(prevRow, computed) ? prevRow : computed;
        if (prevRow !== row) changedRowIds.add(id);
        tickets.push(row);
      }
    } else {
      const prevRows = new Map(prevState.tickets.map((row) => [row.id, row]));
      const changedRows: TicketSummary[] = [];
      for (const id of dirtyTickets) {
        const prevRow = prevRows.get(id);
        if (!prevRow || removedTickets.has(id)) continue;
        const computed = this.#summarize(id);
        if (!computed) continue;
        if (deepEqualJson(prevRow, computed)) continue;
        changedRowIds.add(id);
        changedRows.push(computed);
      }
      tickets = upsertRows(prevState.tickets, changedRows, removedTickets, (row) => row.id);
    }

    const nextCounts = { ...counts, runningTickets: countRunningTickets(tickets) };
    const bounded = boundProjectView(
      {
        ...prevState,
        router: nextRouter,
        counts: deepEqualJson(nextCounts, prevState.counts) ? prevState.counts : nextCounts,
        tickets,
        questions,
      },
      this.#window,
    );
    const finalTickets = sameRefs(bounded.tickets, prevState.tickets)
      ? prevState.tickets
      : bounded.tickets;
    const finalQuestions = sameRefs(bounded.questions, prevState.questions)
      ? prevState.questions
      : bounded.questions;

    if (
      finalTickets === prevState.tickets &&
      finalQuestions === prevState.questions &&
      bounded.counts === prevState.counts &&
      bounded.router === prevState.router &&
      (bounded.history?.tickets ?? 0) === (prevState.history?.tickets ?? 0) &&
      !routerTasksChanged &&
      !projectTasksChanged &&
      forceTickets.size === 0
    )
      return;

    const seq = prevState.seq + 1;
    const prevRevisions = prevState.revisions;
    this.#state = {
      ...bounded,
      seq,
      tickets: finalTickets,
      questions: finalQuestions,
      revisions: {
        taskOwners: taskOwnersChanged ? seq : (prevRevisions?.taskOwners ?? 0),
        projectTasks: projectTasksChanged ? seq : (prevRevisions?.projectTasks ?? 0),
        routerTasks: routerTasksChanged ? seq : (prevRevisions?.routerTasks ?? 0),
        tickets: Object.fromEntries(
          finalTickets.map(({ id }) => [
            id,
            changedRowIds.has(id) || forceTickets.has(id) ? seq : (prevRevisions?.tickets[id] ?? 0),
          ]),
        ),
      },
    };
    for (const listener of [...this.#listeners]) this.#notifyOne(listener, this.#state);
  }
}
