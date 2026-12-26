import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type Cursor,
  type DocumentReader,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Session,
} from "@earendil-works/pi-durable";
import {
  BACKGROUND_SHELL_TASK_NAME,
  type BackgroundTaskRecord,
  backgroundTaskRecordFromTask,
  durableTaskIdOf,
  getConversationTask,
  handoffConversationTask,
  isOwnedBackgroundShellTask,
  isTaskActiveStatus,
  isTaskTerminalStatus,
  killConversationTask,
  listConversationTasks,
  type OutputReadOptions,
  type OutputSlice,
  observeConversationTask,
  openTaskStream,
  readTaskOutput as readTaskLog,
  TaskLogUnavailableError,
  type TaskStream,
} from "@eevee/agent";
import type {
  BackgroundTaskId,
  ListProjectTasksQuery,
  ListTasksQuery,
  ProjectTaskItem,
  TaskCancelReason,
  TaskOwner,
  TicketId,
  WorkerId,
} from "@eevee/protocol";
import { ProjectError } from "./errors.ts";
import { listStoredTickets, readStoredTicket, readTicketsById } from "./ticket-store.ts";
import { requireWorker, workerConversationId } from "./ticket-workers.ts";

export type { TaskOwner };

type ResolvedTask = {
  readonly label: string;
  readonly conversationId: ConversationId;
  readonly record: BackgroundTaskRecord;
};

async function resolveOwner(
  reader: DocumentReader,
  owner: TaskOwner,
  context: Context,
): Promise<{ readonly label: string; readonly conversationId: ConversationId }> {
  if (owner.kind === "router") return { label: "Router", conversationId: ROOT_CONVERSATION_ID };
  const ticket = await readStoredTicket(reader, owner.ticketId, context);
  const worker = requireWorker(ticket, owner.workerId);
  return {
    label: `Ticket ${ticket.id}`,
    conversationId: workerConversationId(worker.id),
  };
}

type TaskSessionReader = DocumentReader & Pick<Harness, "getTask">;
type TaskCommitSource = TaskSessionReader & Pick<Session, "observeCommits">;
type TaskKillSource = TaskSessionReader & Pick<Harness, "abortTask" | "waitForTask">;

function filterAndLimitTasks<T extends BackgroundTaskRecord>(
  tasks: readonly T[],
  options?: ListTasksQuery,
): readonly T[] {
  const status = options?.status ?? "all";
  const limit =
    options?.limit === undefined || !Number.isFinite(options.limit) || options.limit < 0
      ? undefined
      : Math.min(100, Math.floor(options.limit));
  const tail = (items: T[]) =>
    limit === undefined ? items : items.slice(Math.max(0, items.length - limit));
  const active: T[] = [];
  const finished: T[] = [];
  for (const task of tasks) {
    if (status !== "finished" && isTaskActiveStatus(task.status)) active.push(task);
    else if (status !== "active" && isTaskTerminalStatus(task.status)) finished.push(task);
  }
  if (status === "active") return tail(active);
  if (status === "finished") return tail(finished);
  return [...active, ...tail(finished)];
}

async function resolveTask(
  reader: TaskSessionReader,
  owner: TaskOwner,
  taskId: BackgroundTaskId,
  context: Context,
): Promise<ResolvedTask> {
  const { label, conversationId } = await resolveOwner(reader, owner, context);
  const record = await getConversationTask(reader, conversationId, taskId, context);
  if (!record) {
    throw new ProjectError("task_not_found", `Unknown task ${taskId} on ${label}`);
  }
  return { label, conversationId, record };
}

export async function listTasks(
  reader: DocumentReader,
  owner: TaskOwner,
  options: ListTasksQuery | undefined,
  context: Context,
): Promise<readonly BackgroundTaskRecord[]> {
  const { conversationId } = await resolveOwner(reader, owner, context);
  const tasks = await listConversationTasks(reader, conversationId, context);
  return filterAndLimitTasks(tasks, options);
}

type ProjectTaskOwner = {
  conversationId: ConversationId;
  ticketId?: TicketId;
  workerId?: WorkerId;
};

type TaskCommitReader = DocumentReader & Pick<Harness, "commit">;

async function activeShellConversations(
  reader: TaskCommitReader,
  context: Context,
): Promise<ReadonlySet<ConversationId>> {
  return reader.commit(async (tx) => {
    const active = new Set<ConversationId>();
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanTasks({ kind: BACKGROUND_SHELL_TASK_NAME }, 256, cursor);
      for (const task of page.items)
        if (
          task.state.status !== "terminal" &&
          task.state.status !== "completing" &&
          isOwnedBackgroundShellTask(task, task.conversationId, task.id)
        )
          active.add(task.conversationId);
      cursor = page.next;
    } while (cursor !== undefined);
    return active;
  }, context);
}

async function projectTaskOwners(
  reader: TaskCommitReader,
  context: Context,
  { ticketId, status }: ListProjectTasksQuery = {},
): Promise<ProjectTaskOwner[]> {
  const owners: ProjectTaskOwner[] =
    ticketId === undefined ? [{ conversationId: ROOT_CONVERSATION_ID }] : [];
  const tickets = ticketId
    ? await readTicketsById(reader, [ticketId], context)
    : await listStoredTickets(reader, context);
  const activeConversations =
    status === "active" ? await activeShellConversations(reader, context) : undefined;
  for (const ticket of tickets) {
    for (const worker of ticket.workers) {
      const conversationId = workerConversationId(worker.id);
      if (activeConversations && !activeConversations.has(conversationId)) continue;
      owners.push({
        conversationId,
        ticketId: ticket.id,
        workerId: worker.id,
      });
    }
  }
  return owners;
}

export async function listProjectTasks(
  reader: TaskCommitReader,
  options: ListProjectTasksQuery | undefined,
  context: Context,
): Promise<readonly ProjectTaskItem[]> {
  const owners = await projectTaskOwners(reader, context, options);
  const perOwner = await Promise.all(
    owners.map(async (owner): Promise<readonly ProjectTaskItem[]> => {
      const tasks = await listConversationTasks(reader, owner.conversationId, context);
      return tasks.map((task) => ({
        ...task,
        ...(owner.ticketId === undefined ? {} : { ticketId: owner.ticketId }),
        ...(owner.workerId === undefined ? {} : { workerId: owner.workerId }),
      }));
    }),
  );
  const all = perOwner.flat().sort((a, b) => a.startedAt - b.startedAt);
  return filterAndLimitTasks(all, options);
}

export async function readTaskOutput(
  reader: TaskSessionReader,
  owner: TaskOwner,
  taskId: BackgroundTaskId,
  options: OutputReadOptions | undefined,
  context: Context,
): Promise<{ readonly task: BackgroundTaskRecord; readonly output: OutputSlice }> {
  const { record } = await resolveTask(reader, owner, taskId, context);
  try {
    const output = await readTaskLog(record, options);
    return { task: record, output };
  } catch (error) {
    if (error instanceof TaskLogUnavailableError) {
      throw new ProjectError("log_unavailable", error.message);
    }
    throw error;
  }
}

export async function subscribeTaskStream(
  source: TaskCommitSource,
  owner: TaskOwner,
  taskId: BackgroundTaskId,
  options: OutputReadOptions | undefined,
  context: Context,
): Promise<TaskStream> {
  const { conversationId, record } = await resolveTask(source, owner, taskId, context);
  try {
    return await openTaskStream({
      conversationId,
      record,
      ...(options === undefined ? {} : { options }),
      readTask: () => getConversationTask(source, conversationId, record.id, context),
      observeTask: (listener) =>
        observeConversationTask(source, conversationId, record.id, listener),
    });
  } catch (error) {
    if (error instanceof TaskLogUnavailableError) {
      throw new ProjectError("log_unavailable", error.message);
    }
    throw error;
  }
}

export async function killTask(
  harness: TaskKillSource,
  owner: TaskOwner,
  taskId: BackgroundTaskId,
  context: Context,
): Promise<BackgroundTaskRecord> {
  const { label, conversationId, record } = await resolveTask(harness, owner, taskId, context);
  if (!isTaskActiveStatus(record.status)) {
    throw new ProjectError(
      "task_not_running",
      `Task ${record.id} on ${label} is not running (${record.status})`,
    );
  }
  const { record: updated } = await killConversationTask(
    harness,
    conversationId,
    record.id,
    "user",
    context,
  );
  if (updated === undefined) {
    throw new Error(`Task ${record.id} on ${label} disappeared after kill`);
  }
  return updated;
}

export async function handoffTask(
  harness: Harness,
  owner: TaskOwner,
  taskId: BackgroundTaskId,
  context: Context,
): Promise<BackgroundTaskRecord> {
  const { label, conversationId } = await resolveOwner(harness, owner, context);
  const record = await handoffConversationTask(harness, conversationId, taskId, context);
  if (record) return record;

  const durableId = durableTaskIdOf(taskId);
  const task = await harness.getTask(durableId, context);
  if (
    task?.id === durableId &&
    task.conversationId === conversationId &&
    task.kind === BACKGROUND_SHELL_TASK_NAME &&
    task.background &&
    (task.state.outcome || task.abortRequested)
  ) {
    const { status } = backgroundTaskRecordFromTask(task);
    throw new ProjectError(
      "task_not_running",
      `Task ${taskId} on ${label} is not running (${status})`,
    );
  }
  throw new ProjectError("task_not_found", `Unknown task ${taskId} on ${label}`);
}

export async function killConversationTasks(
  harness: Harness,
  conversationId: ConversationId,
  reason: TaskCancelReason,
  context: Context,
): Promise<number> {
  const tasks = await listConversationTasks(harness, conversationId, context);
  const active = tasks.filter((task) => isTaskActiveStatus(task.status));
  await Promise.all(
    active.map((task) => killConversationTask(harness, conversationId, task.id, reason, context)),
  );
  return active.length;
}
