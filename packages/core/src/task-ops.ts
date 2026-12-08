import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, DocumentReader, Harness, Session } from "@earendil-works/pi-durable";
import {
  type BackgroundTaskRecord,
  getConversationTask,
  isTaskActiveStatus,
  isTaskTerminalStatus,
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
import type { ProjectTaskItem, TaskListStatusFilter, Worker } from "@eevee/protocol";
import { ProjectError } from "./errors.ts";
import { listWorkers, readWorker } from "./worker-ops.ts";

export type ListWorkerTasksOptions = {
  readonly status?: TaskListStatusFilter;
  readonly limit?: number;
};

export type ResolvedWorkerTask = {
  readonly worker: Worker;
  readonly conversationId: ConversationId;
  readonly record: BackgroundTaskRecord;
};

export type TaskCommitSource = DocumentReader & Pick<Session, "observeCommits">;

function filterAndLimitTasks<T extends BackgroundTaskRecord>(
  tasks: readonly T[],
  options?: ListWorkerTasksOptions,
): readonly T[] {
  const status = options?.status ?? "all";
  const limit =
    options?.limit === undefined || !Number.isFinite(options.limit) || options.limit < 0
      ? undefined
      : Math.min(100, Math.floor(options.limit));
  if (status === "active") {
    const active = tasks.filter((task) => isTaskActiveStatus(task.status));
    return limit === undefined ? active : limit === 0 ? [] : active.slice(-limit);
  }
  if (status === "finished") {
    const finished = tasks.filter((task) => isTaskTerminalStatus(task.status));
    return limit === undefined ? finished : limit === 0 ? [] : finished.slice(-limit);
  }
  const active: T[] = [];
  const finished: T[] = [];
  for (const task of tasks) {
    if (isTaskActiveStatus(task.status)) active.push(task);
    else if (isTaskTerminalStatus(task.status)) finished.push(task);
  }
  const boundedFinished =
    limit === undefined ? finished : limit === 0 ? [] : finished.slice(-limit);
  return [...active, ...boundedFinished];
}

export async function resolveWorkerTask(
  reader: DocumentReader,
  rawWorkerId: string,
  taskId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<ResolvedWorkerTask> {
  const worker = await readWorker(reader, rawWorkerId, context);
  const conversationId = worker.conversationId as ConversationId;
  const tasks = await listConversationTasks(reader, conversationId, context);
  const resolution = resolveTaskId(tasks, taskId);
  if (resolution.kind === "not_found") {
    throw new ProjectError("task_not_found", `Unknown task ${taskId} on worker ${worker.id}`);
  }
  if (resolution.kind === "ambiguous") {
    throw new ProjectError(
      "task_ambiguous",
      `Ambiguous task id "${taskId}" on worker ${worker.id}; matches: ${resolution.matches.map((m) => m.id).join(", ")}.`,
    );
  }
  return { worker, conversationId, record: resolution.record };
}

export async function listWorkerTasks(
  reader: DocumentReader,
  rawWorkerId: string,
  options?: ListWorkerTasksOptions,
  context: Context = BACKGROUND_CONTEXT,
  taskManager?: TaskManager,
): Promise<readonly BackgroundTaskRecord[]> {
  const worker = await readWorker(reader, rawWorkerId, context);
  const conversationId = worker.conversationId as ConversationId;
  const rawTasks = await listConversationTasks(reader, conversationId, context);
  const tasks =
    taskManager === undefined
      ? rawTasks
      : rawTasks.map((task) => taskManager.overlayLastOutputAt(conversationId, task));
  return filterAndLimitTasks(tasks, options);
}

export async function listProjectTasks(
  reader: DocumentReader,
  options?: ListWorkerTasksOptions,
  context: Context = BACKGROUND_CONTEXT,
  taskManager?: TaskManager,
): Promise<readonly ProjectTaskItem[]> {
  const workers = await listWorkers(reader, context);
  const perWorker = await Promise.all(
    workers.map(async (worker): Promise<readonly ProjectTaskItem[]> => {
      const convId = worker.conversationId as ConversationId;
      const tasks = await listConversationTasks(reader, convId, context);
      return tasks.map((task) => {
        const overlaid =
          taskManager === undefined ? task : taskManager.overlayLastOutputAt(convId, task);
        return { ...overlaid, workerId: worker.id };
      });
    }),
  );
  const all = perWorker.flat().sort((a, b) => a.startedAt - b.startedAt);
  return filterAndLimitTasks(all, options);
}

export async function readWorkerTaskOutput(
  reader: DocumentReader,
  taskManager: TaskManager,
  rawWorkerId: string,
  taskId: string,
  options?: OutputReadOptions,
  context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly task: BackgroundTaskRecord; readonly output: OutputSlice }> {
  const { conversationId, record } = await resolveWorkerTask(reader, rawWorkerId, taskId, context);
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

export async function subscribeWorkerTaskOutput(
  reader: DocumentReader,
  taskManager: TaskManager,
  rawWorkerId: string,
  taskId: string,
  listener: (chunk: string) => void,
  context: Context = BACKGROUND_CONTEXT,
): Promise<(() => void) | undefined> {
  const { conversationId, record } = await resolveWorkerTask(reader, rawWorkerId, taskId, context);
  return taskManager.subscribeOutput(conversationId, record.id, listener);
}

export async function subscribeWorkerTaskStream(
  source: TaskCommitSource,
  taskManager: TaskManager,
  rawWorkerId: string,
  taskId: string,
  options?: OutputReadOptions,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TaskStream> {
  const { conversationId, record } = await resolveWorkerTask(source, rawWorkerId, taskId, context);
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

export async function killWorkerTask(
  harness: Harness,
  taskManager: TaskManager,
  rawWorkerId: string,
  taskId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<BackgroundTaskRecord> {
  const { worker, conversationId, record } = await resolveWorkerTask(
    harness,
    rawWorkerId,
    taskId,
    context,
  );
  if (!isTaskActiveStatus(record.status)) {
    throw new ProjectError(
      "task_not_running",
      `Task ${record.id} on worker ${worker.id} is not running (${record.status})`,
    );
  }
  const { record: updated } = await killConversationTask(
    taskManager,
    conversationId,
    record,
    "user",
    {
      commit: (change, ctx) => harness.commit(change, ctx),
      snapshot: (token, convId, key, ctx) => harness.snapshot(token, convId, key, ctx),
      waitForTask: (id, ctx) => harness.waitForTask(id, ctx),
      abortTask: (id, ctx) => harness.abortTask(id, ctx),
      now: () => Date.now(),
    },
    context,
  );
  if (updated === undefined) {
    throw new Error(`Task ${record.id} on worker ${worker.id} disappeared after kill`);
  }
  return updated;
}
