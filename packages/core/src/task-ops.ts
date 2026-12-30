import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type DocumentReader,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Session,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  type BackgroundTaskRecord,
  backgroundTaskRecordFromTask,
  durableTaskIdOf,
  getConversationTask,
  handoffConversationTask,
  isOwnedBackgroundShellTask,
  isOwnedShellTask,
  isTaskActiveStatus,
  killConversationTask,
  type OutputReadOptions,
  type OutputSlice,
  observeConversationTask,
  openTaskStream,
  readTaskOutput as readTaskLog,
  scanBackgroundShellTasks,
  type TaskLogPath,
  TaskLogUnavailableError,
  type TaskStream,
} from "@eevee/agent";
import {
  type AgentRef,
  type BackgroundTaskId,
  type ListTasksQuery,
  type OwnedTask,
  WorkerId,
} from "@eevee/protocol";
import { resolveAgentId } from "./agents.ts";
import { ProjectError } from "./errors.ts";
import { workerInTx } from "./ticket-store.ts";

type ResolvedTask = {
  readonly label: string;
  readonly conversationId: ConversationId;
  readonly record: BackgroundTaskRecord;
};

async function resolveOwner(reader: TaskCommitReader, owner: AgentRef, context: Context) {
  return {
    label: owner.kind === "router" ? "Router" : `Ticket ${owner.ticketId}`,
    conversationId: await resolveAgentId(reader, owner, context),
  };
}

type TaskCommitReader = DocumentReader & Pick<Harness, "commit">;
type TaskSessionReader = TaskCommitReader & Pick<Harness, "getTask">;
type TaskCommitSource = TaskSessionReader & Pick<Session, "observeCommits">;
type TaskKillSource = TaskSessionReader & Pick<Harness, "abortTask" | "waitForTask">;

async function resolveTask(
  reader: TaskSessionReader,
  owner: AgentRef,
  taskId: BackgroundTaskId,
  context: Context,
  resolveLog?: TaskLogPath,
): Promise<ResolvedTask> {
  const { label, conversationId } = await resolveOwner(reader, owner, context);
  const record = await getConversationTask(reader, conversationId, taskId, context, resolveLog);
  if (!record) {
    throw new ProjectError("task_not_found", `Unknown task ${taskId} on ${label}`);
  }
  return { label, conversationId, record };
}

async function taskOwner(tx: Tx, conversationId: ConversationId): Promise<AgentRef | undefined> {
  if (conversationId === ROOT_CONVERSATION_ID) return { kind: "router" };
  const run = await workerInTx(tx, WorkerId.from(conversationId));
  if (run) return { kind: "worker", ticketId: run.ticket.id, workerId: run.worker.id };
}

export function lookupTask(
  reader: TaskCommitReader,
  taskId: BackgroundTaskId,
  context: Context,
  resolveLog?: TaskLogPath,
): Promise<OwnedTask> {
  return reader.commit(async (tx) => {
    const id = durableTaskIdOf(taskId);
    const task = await tx.task(id);
    if (task && isOwnedBackgroundShellTask(task, task.conversationId, id)) {
      const owner = await taskOwner(tx, task.conversationId);
      if (owner) return { ...backgroundTaskRecordFromTask(task, resolveLog), owner };
    }
    throw new ProjectError("task_not_found", `Unknown task ${taskId}`);
  }, context);
}

async function taskWindow<T extends BackgroundTaskRecord>(
  tx: Tx,
  conversationId: ConversationId | undefined,
  options: ListTasksQuery | undefined,
  resolveLog: TaskLogPath | undefined,
  project: (record: BackgroundTaskRecord, id: ConversationId) => T | Promise<T | undefined>,
) {
  const status = options?.status ?? "all";
  const limit =
    options?.limit === undefined || !Number.isFinite(options.limit) || options.limit < 0
      ? undefined
      : Math.min(100, Math.floor(options.limit));
  const active: T[] = [];
  const finished: T[] = [];
  if (status !== "finished") {
    for await (const task of scanBackgroundShellTasks(tx, conversationId, true, "descending")) {
      const record = await project(
        backgroundTaskRecordFromTask(task, resolveLog),
        task.conversationId,
      );
      if (record) active.push(record);
    }
    active.sort((a, b) => durableTaskIdOf(b.id) - durableTaskIdOf(a.id));
    if (status === "active" && limit !== undefined) active.splice(limit);
  }
  if (status !== "active" && limit !== 0) {
    for await (const task of scanBackgroundShellTasks(tx, conversationId, false, "descending")) {
      if (!task.state.outcome) continue;
      const record = await project(
        backgroundTaskRecordFromTask(task, resolveLog),
        task.conversationId,
      );
      if (record) finished.push(record);
      if (finished.length === limit) break;
    }
  }
  return { active, finished };
}

export function listProjectTasks(
  reader: TaskCommitReader,
  options: ListTasksQuery | undefined,
  context: Context,
  resolveLog?: TaskLogPath,
): Promise<OwnedTask[]> {
  return reader.commit(async (tx) => {
    const owners = new Map<ConversationId, AgentRef | undefined>();
    const query = options?.status === "active" ? options : { limit: 100, ...options };
    const { active, finished } = await taskWindow(
      tx,
      undefined,
      query,
      resolveLog,
      async (record, id) => {
        if (!owners.has(id)) owners.set(id, await taskOwner(tx, id));
        const owner = owners.get(id);
        if (owner) return { ...record, owner };
      },
    );
    finished.sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));
    return [...active, ...finished];
  }, context);
}

export async function listTasks(
  reader: TaskCommitReader,
  owner: AgentRef,
  options: ListTasksQuery | undefined,
  context: Context,
  resolveLog?: TaskLogPath,
): Promise<readonly BackgroundTaskRecord[]> {
  const conversationId = await resolveAgentId(reader, owner, context);
  return reader.commit(async (tx) => {
    const { active, finished } = await taskWindow(
      tx,
      conversationId,
      options,
      resolveLog,
      (record) => record,
    );
    return [...active.reverse(), ...finished.reverse()];
  }, context);
}

export async function readTaskOutput(
  reader: TaskSessionReader,
  owner: AgentRef,
  taskId: BackgroundTaskId,
  options: OutputReadOptions | undefined,
  context: Context,
  resolveLog?: TaskLogPath,
): Promise<{ readonly task: BackgroundTaskRecord; readonly output: OutputSlice }> {
  const { record } = await resolveTask(reader, owner, taskId, context, resolveLog);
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
  owner: AgentRef,
  taskId: BackgroundTaskId,
  options: OutputReadOptions | undefined,
  context: Context,
  resolveLog?: TaskLogPath,
): Promise<TaskStream> {
  const { conversationId, record } = await resolveTask(source, owner, taskId, context, resolveLog);
  try {
    return await openTaskStream({
      conversationId,
      record,
      ...(options === undefined ? {} : { options }),
      readTask: () => getConversationTask(source, conversationId, record.id, context, resolveLog),
      observeTask: (listener) =>
        observeConversationTask(source, conversationId, record.id, listener, resolveLog),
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
  owner: AgentRef,
  taskId: BackgroundTaskId,
  context: Context,
  resolveLog?: TaskLogPath,
): Promise<BackgroundTaskRecord> {
  const { label, conversationId, record } = await resolveTask(
    harness,
    owner,
    taskId,
    context,
    resolveLog,
  );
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
    resolveLog,
  );
  if (updated === undefined) {
    throw new Error(`Task ${record.id} on ${label} disappeared after kill`);
  }
  return updated;
}

export async function handoffTask(
  harness: Harness,
  owner: AgentRef,
  taskId: BackgroundTaskId,
  context: Context,
  resolveLog?: TaskLogPath,
): Promise<BackgroundTaskRecord> {
  const { label, conversationId } = await resolveOwner(harness, owner, context);
  const record = await handoffConversationTask(
    harness,
    conversationId,
    taskId,
    context,
    resolveLog,
  );
  if (record) return record;

  const durableId = durableTaskIdOf(taskId);
  const task = await harness.getTask(durableId, context);
  if (
    isOwnedShellTask(task, conversationId, durableId) &&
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
