import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  type ConversationId,
  type DocumentReader,
  defineDoc,
  defineDocFamily,
  type Harness,
  type TaskId,
  type TaskRecord,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  BackgroundTaskId,
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  isActiveTaskStatus as isTaskActiveStatus,
  isTerminalTaskStatus as isTaskTerminalStatus,
} from "@eevee/protocol";

export const TASKS_TOOL_NAME = "tasks";
export const BACKGROUND_SHELL_TASK_NAME = "eevee.background-shell";
export const LOST_TASK_HANDLE_DETAIL =
  "Eevee restarted and lost this task's execution handle. Outcome unknown — the process may still be running or may have partially modified external state. Check logs/state before re-running.";

export {
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  isTaskActiveStatus,
  isTaskTerminalStatus,
};

type TasksBoard = {
  order: BackgroundTaskId[];
};

export const TasksBoardDoc = defineDoc<TasksBoard>({
  kind: "eevee.tasks-board",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ order: [] }),
  checkpointWhen: () => true,
});

export const TaskRecordDoc = defineDocFamily<BackgroundTaskRecord, BackgroundTaskRecord | null>({
  kind: "eevee.task-record",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  family: true,
  initial: (seed) => {
    if (seed === null) throw new Error("Task record does not exist");
    return { ...seed };
  },
  checkpointWhen: () => true,
});

export const TASK_RECORD_DOC_KIND = TaskRecordDoc.definition.kind;

export function durableTaskIdOf(taskId: BackgroundTaskId): TaskId {
  return BackgroundTaskId.number(taskId) as TaskId;
}

export function isOwnedBackgroundShellTask(
  task: TaskRecord<JsonValue, JsonValue, unknown> | undefined,
  conversationId: ConversationId,
  id: TaskId,
): task is TaskRecord<JsonValue, JsonValue, unknown> {
  return (
    task?.id === id &&
    task.conversationId === conversationId &&
    task.kind === BACKGROUND_SHELL_TASK_NAME &&
    task.background
  );
}

export async function pendingTasksInTx(tx: Tx, conversationId: ConversationId) {
  const { order } = await tx.doc(TasksBoardDoc, conversationId);
  const tasks = await Promise.all(
    order.map((id) => tx.doc(TaskRecordDoc, conversationId, id, null)),
  );
  return tasks.filter((task) => isTaskActiveStatus(task.status));
}

export async function listConversationTasks(
  reader: DocumentReader,
  conversationId: ConversationId,
  context: Context,
): Promise<BackgroundTaskRecord[]> {
  const board = await reader.snapshot(TasksBoardDoc, conversationId, context);
  const order = board?.order;
  if (order === undefined || order.length === 0) return [];
  const snapshots = await Promise.all(
    order.map((taskId) => reader.snapshot(TaskRecordDoc, conversationId, taskId, context)),
  );
  const records: BackgroundTaskRecord[] = [];
  for (const [index, record] of snapshots.entries()) {
    if (record && record.id === order[index]) records.push({ ...record });
  }
  return records;
}

export async function getConversationTask(
  reader: DocumentReader & Pick<Harness, "getTask">,
  conversationId: ConversationId,
  taskId: BackgroundTaskId,
  context: Context,
): Promise<BackgroundTaskRecord | undefined> {
  const board = await reader.snapshot(TasksBoardDoc, conversationId, context);
  if (!board?.order.includes(taskId)) return;
  const id = durableTaskIdOf(taskId);
  const task = await reader.getTask(id, context);
  if (!isOwnedBackgroundShellTask(task, conversationId, id)) return;
  const record = await reader.snapshot(TaskRecordDoc, conversationId, taskId, context);
  if (record?.id === taskId) return { ...record };
}

export function describeTaskOutcome(record: BackgroundTaskRecord): string {
  switch (record.status) {
    case "queued":
      return "queued";
    case "running":
      return "running";
    case "stopping":
      return "stopping";
    case "completed":
      return record.exitCode === undefined ? "completed" : `completed with code ${record.exitCode}`;
    case "failed":
      if (record.exitCode !== undefined && record.error !== undefined) {
        return `failed with code ${record.exitCode}: ${record.error}`;
      }
      if (record.exitCode !== undefined) {
        return `failed with code ${record.exitCode}`;
      }
      return record.error === undefined ? "failed" : `failed: ${record.error}`;
    case "timed_out":
      if (record.error === undefined) return "timed out";
      if (record.error.startsWith("timeout:")) {
        const secs = record.error.slice("timeout:".length);
        return secs !== "" && secs !== "undefined" ? `timed out after ${secs}s` : "timed out";
      }
      return /timed?\s*out/i.test(record.error) ? record.error : `timed out: ${record.error}`;
    case "cancelled":
      if (record.cancelReason === "user") return "cancelled by user";
      return record.cancelReason === "shutdown" ? "cancelled because Eevee shut down" : "cancelled";
    case "interrupted":
      return record.error ?? LOST_TASK_HANDLE_DETAIL;
  }
}
