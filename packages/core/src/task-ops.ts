import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type DocumentReader,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Session,
} from "@earendil-works/pi-durable";
import {
  type BackgroundTaskRecord,
  getConversationTask,
  isTaskActiveStatus,
  isTaskTerminalStatus,
  type KillConversationTaskOperations,
  killConversationTask,
  listConversationTasks,
  type OutputReadOptions,
  type OutputSlice,
  observeConversationTask,
  resolveTaskId,
  TaskLogUnavailableError,
  type TaskManager,
  type TaskStream,
} from "@eevee/agent";
import type {
  ListProjectTasksQuery,
  ListTasksQuery,
  ProjectTaskItem,
  TaskCancelReason,
} from "@eevee/protocol";
import { ProjectError } from "./errors.ts";
import { listStoredTickets, readStoredTicket } from "./ticket-ops.ts";
import { requireWorker } from "./ticket-workers.ts";

export type TaskOwner =
  | { readonly kind: "router" }
  | {
      readonly kind: "ticket";
      readonly ticketId: string;
      readonly conversationId: number;
    };

export type ResolvedTask = {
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
  const worker = requireWorker(ticket, owner.conversationId);
  return {
    label: `Ticket ${ticket.id}`,
    conversationId: worker.conversationId as ConversationId,
  };
}

export type TaskCommitSource = DocumentReader & Pick<Session, "observeCommits">;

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

export async function resolveTask(
  reader: DocumentReader,
  owner: TaskOwner,
  taskId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<ResolvedTask> {
  const { label, conversationId } = await resolveOwner(reader, owner, context);
  const tasks = await listConversationTasks(reader, conversationId, context);
  const resolution = resolveTaskId(tasks, taskId);
  if (resolution.kind === "not_found") {
    throw new ProjectError("task_not_found", `Unknown task ${taskId} on ${label}`);
  }
  if (resolution.kind === "ambiguous") {
    throw new ProjectError(
      "task_ambiguous",
      `Ambiguous task id "${taskId}" on ${label}; matches: ${resolution.matches.map((m) => m.id).join(", ")}.`,
    );
  }
  return { label, conversationId, record: resolution.record };
}

export async function listTasks(
  reader: DocumentReader,
  owner: TaskOwner,
  options?: ListTasksQuery,
  context: Context = BACKGROUND_CONTEXT,
  taskManager?: TaskManager,
): Promise<readonly BackgroundTaskRecord[]> {
  const { conversationId } = await resolveOwner(reader, owner, context);
  const rawTasks = await listConversationTasks(reader, conversationId, context);
  const tasks =
    taskManager === undefined
      ? rawTasks
      : rawTasks.map((task) => taskManager.overlayLastOutputAt(conversationId, task));
  return filterAndLimitTasks(tasks, options);
}

type ProjectTaskOwner = { conversationId: ConversationId; ticketId?: string };

export async function projectTaskOwners(
  reader: DocumentReader,
  context: Context,
  { ticketId, status }: ListProjectTasksQuery = {},
): Promise<ProjectTaskOwner[]> {
  const owners: ProjectTaskOwner[] =
    ticketId === undefined ? [{ conversationId: ROOT_CONVERSATION_ID }] : [];
  for (const ticket of await listStoredTickets(reader, context)) {
    if (ticketId !== undefined && ticket.id !== ticketId) continue;
    if (status === "active" && !ticket.activeTasks) continue;
    for (const worker of ticket.workers) {
      if (status === "active" && !worker.activeTasks) continue;
      owners.push({ conversationId: worker.conversationId as ConversationId, ticketId: ticket.id });
    }
  }
  return owners;
}

export async function listProjectTasks(
  reader: DocumentReader,
  options?: ListProjectTasksQuery,
  context: Context = BACKGROUND_CONTEXT,
  taskManager?: TaskManager,
): Promise<readonly ProjectTaskItem[]> {
  const owners = await projectTaskOwners(reader, context, options);
  const perOwner = await Promise.all(
    owners.map(async (owner): Promise<readonly ProjectTaskItem[]> => {
      const tasks = await listConversationTasks(reader, owner.conversationId, context);
      return tasks.map((task) => {
        const overlaid =
          taskManager === undefined
            ? task
            : taskManager.overlayLastOutputAt(owner.conversationId, task);
        return {
          ...overlaid,
          conversationId: owner.conversationId,
          ...(owner.ticketId === undefined ? {} : { ticketId: owner.ticketId }),
        };
      });
    }),
  );
  const all = perOwner.flat().sort((a, b) => a.startedAt - b.startedAt);
  return filterAndLimitTasks(all, options);
}

export async function readTaskOutput(
  reader: DocumentReader,
  taskManager: TaskManager,
  owner: TaskOwner,
  taskId: string,
  options?: OutputReadOptions,
  context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly task: BackgroundTaskRecord; readonly output: OutputSlice }> {
  const { conversationId, record } = await resolveTask(reader, owner, taskId, context);
  try {
    const output = await taskManager.readOutput(conversationId, record.id, record, options);
    return {
      task: taskManager.overlayLastOutputAt(conversationId, record),
      output,
    };
  } catch (error) {
    if (error instanceof TaskLogUnavailableError) {
      throw new ProjectError("log_unavailable", error.message);
    }
    throw error;
  }
}

export async function subscribeTaskOutput(
  reader: DocumentReader,
  taskManager: TaskManager,
  owner: TaskOwner,
  taskId: string,
  listener: (chunk: string) => void,
  context: Context = BACKGROUND_CONTEXT,
): Promise<(() => void) | undefined> {
  const { conversationId, record } = await resolveTask(reader, owner, taskId, context);
  return taskManager.subscribeOutput(conversationId, record.id, listener);
}

export async function subscribeTaskStream(
  source: TaskCommitSource,
  taskManager: TaskManager,
  owner: TaskOwner,
  taskId: string,
  options?: OutputReadOptions,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TaskStream> {
  const { conversationId, record } = await resolveTask(source, owner, taskId, context);
  try {
    return await taskManager.openStream({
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

function killOperations(harness: Harness): KillConversationTaskOperations {
  return {
    commit: (change, ctx) => harness.commit(change, ctx),
    snapshot: (token, convId, key, ctx) => harness.snapshot(token, convId, key, ctx),
    waitForTask: (id, ctx) => harness.waitForTask(id, ctx),
    abortTask: (id, ctx) => harness.abortTask(id, ctx),
    now: () => Date.now(),
  };
}

export async function killTask(
  harness: Harness,
  taskManager: TaskManager,
  owner: TaskOwner,
  taskId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<BackgroundTaskRecord> {
  const { label, conversationId, record } = await resolveTask(harness, owner, taskId, context);
  if (!isTaskActiveStatus(record.status)) {
    throw new ProjectError(
      "task_not_running",
      `Task ${record.id} on ${label} is not running (${record.status})`,
    );
  }
  const { record: updated } = await killConversationTask(
    taskManager,
    conversationId,
    record,
    "user",
    killOperations(harness),
    context,
  );
  if (updated === undefined) {
    throw new Error(`Task ${record.id} on ${label} disappeared after kill`);
  }
  return updated;
}

export async function killConversationTasks(
  harness: Harness,
  taskManager: TaskManager,
  conversationId: ConversationId,
  reason: TaskCancelReason,
  context: Context = BACKGROUND_CONTEXT,
): Promise<number> {
  const tasks = await listConversationTasks(harness, conversationId, context);
  const active = tasks.filter((task) => isTaskActiveStatus(task.status));
  await Promise.all(
    active.map((task) =>
      killConversationTask(
        taskManager,
        conversationId,
        task,
        reason,
        killOperations(harness),
        context,
      ),
    ),
  );
  return active.length;
}
