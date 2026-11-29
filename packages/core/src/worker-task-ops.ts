import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { DocumentReader, Harness, Session } from "@earendil-works/pi-durable";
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
  type TaskManager,
  type TaskStream,
} from "@eevee/agent";
import type { TaskListStatusFilter } from "@eevee/protocol";
import type { WorkerDocState, WorkerId } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { resolveWorkerDoc } from "./worker-ops.ts";

export type ListWorkerTasksOptions = {
  readonly status?: TaskListStatusFilter;
  readonly limit?: number;
};

export type ResolvedWorkerTask = {
  readonly worker: WorkerDocState;
  readonly record: BackgroundTaskRecord;
};

export async function resolveWorkerTask(
  reader: DocumentReader,
  workerId: WorkerId,
  taskId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<ResolvedWorkerTask> {
  const worker = await resolveWorkerDoc(reader, workerId, context);
  const tasks = await listConversationTasks(reader, worker.conversationId, context);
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
  return { worker, record: resolution.record };
}

export async function listWorkerTasks(
  reader: DocumentReader,
  workerId: WorkerId,
  options?: ListWorkerTasksOptions,
  context: Context = BACKGROUND_CONTEXT,
): Promise<readonly BackgroundTaskRecord[]> {
  const worker = await resolveWorkerDoc(reader, workerId, context);
  const tasks = await listConversationTasks(reader, worker.conversationId, context);
  const status = options?.status ?? "all";
  const limit =
    options?.limit === undefined || !Number.isFinite(options.limit) || options.limit < 0
      ? undefined
      : Math.min(100, Math.floor(options.limit));
  const active = tasks.filter((task) => isTaskActiveStatus(task.status));
  const finished = tasks.filter((task) => isTaskTerminalStatus(task.status));
  if (status === "active") {
    return limit === undefined ? active : limit === 0 ? [] : active.slice(-limit);
  }
  const boundedFinished =
    limit === undefined ? finished : limit === 0 ? [] : finished.slice(-limit);
  return status === "finished" ? boundedFinished : [...active, ...boundedFinished];
}

export async function readWorkerTaskOutput(
  reader: DocumentReader,
  taskManager: TaskManager,
  workerId: WorkerId,
  taskId: string,
  options?: OutputReadOptions,
  context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly task: BackgroundTaskRecord; readonly output: OutputSlice }> {
  const { worker, record } = await resolveWorkerTask(reader, workerId, taskId, context);
  return {
    task: record,
    output: await taskManager.readOutput(worker.conversationId, record.id, record, options),
  };
}

export async function subscribeWorkerTaskOutput(
  reader: DocumentReader,
  taskManager: TaskManager,
  workerId: WorkerId,
  taskId: string,
  listener: (chunk: string) => void,
  context: Context = BACKGROUND_CONTEXT,
): Promise<(() => void) | undefined> {
  const { worker, record } = await resolveWorkerTask(reader, workerId, taskId, context);
  return taskManager.subscribeOutput(worker.conversationId, record.id, listener);
}

export type TaskCommitSource = DocumentReader & Pick<Session, "observeCommits">;

export async function subscribeWorkerTaskStream(
  source: TaskCommitSource,
  taskManager: TaskManager,
  workerId: WorkerId,
  taskId: string,
  options?: OutputReadOptions,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TaskStream> {
  const { worker, record } = await resolveWorkerTask(source, workerId, taskId, context);
  return taskManager.openStream({
    conversationId: worker.conversationId,
    record,
    ...(options === undefined ? {} : { options }),
    readTask: () => getConversationTask(source, worker.conversationId, record.id, context),
    observeTask: (listener) =>
      observeConversationTask(source, worker.conversationId, record.id, listener),
  });
}

export async function killWorkerTask(
  harness: Harness,
  taskManager: TaskManager,
  workerId: WorkerId,
  taskId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<BackgroundTaskRecord> {
  const { worker, record } = await resolveWorkerTask(harness, workerId, taskId, context);
  if (!isTaskActiveStatus(record.status)) {
    throw new ProjectError(
      "task_not_running",
      `Task ${record.id} on worker ${workerId} is not running (${record.status})`,
    );
  }
  const { record: updated } = await killConversationTask(
    taskManager,
    worker.conversationId,
    record,
    "user",
    {
      commit: (change, ctx) => harness.commit(change, ctx),
      snapshot: (token, conversationId, key, ctx) =>
        harness.snapshot(token, conversationId, key, ctx),
      waitForTask: (id, ctx) => harness.waitForTask(id, ctx),
      abortTask: (id, ctx) => harness.abortTask(id, ctx),
      now: () => Date.now(),
    },
    context,
  );
  if (updated === undefined) {
    throw new Error(`Task ${record.id} on worker ${workerId} disappeared after kill`);
  }
  return updated;
}
