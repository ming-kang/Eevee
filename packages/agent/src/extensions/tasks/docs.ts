import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type DocumentReader,
  defineDoc,
  defineDocFamily,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  isActiveTaskStatus as isTaskActiveStatus,
  isTerminalTaskStatus as isTaskTerminalStatus,
} from "@eevee/protocol";

export const TASKS_EXTENSION = "eevee.tasks";
export const TASKS_TOOL_NAME = "tasks";
export const TASK_NOTIFICATION_ENTRY_KIND = "eevee.task-notification";
export const LOST_TASK_HANDLE_DETAIL =
  "Eevee restarted and lost this task's execution handle. Outcome unknown — the process may still be running or may have partially modified external state. Check logs/state before re-running.";

export {
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  isTaskActiveStatus,
  isTaskTerminalStatus,
};

export type TaskIdResolution =
  | { readonly kind: "match"; readonly record: BackgroundTaskRecord }
  | { readonly kind: "ambiguous"; readonly matches: readonly BackgroundTaskRecord[] }
  | { readonly kind: "not_found" };

export type TasksBoard = {
  nextSeq: number;
  order: string[];
};

export const TasksBoardDoc = defineDoc<TasksBoard>({
  kind: "eevee.tasks-board",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ nextSeq: 1, order: [] }),
  checkpointWhen: () => true,
});

export const TaskRecordDoc = defineDocFamily<BackgroundTaskRecord, null>({
  kind: "eevee.task-record",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  family: true,
  initial: () => ({ id: "", command: "", status: "running", startedAt: 0 }),
  checkpointWhen: () => true,
});

export const TASK_RECORD_DOC_KIND = TaskRecordDoc.definition.kind;

export const TASK_DOCUMENT_KINDS: ReadonlySet<string> = new Set([
  TasksBoardDoc.definition.kind,
  TASK_RECORD_DOC_KIND,
]);

export async function countActiveTasksInTx(
  tx: Tx,
  conversationId: ConversationId,
): Promise<number> {
  const board = await tx.doc(TasksBoardDoc, conversationId);
  let active = 0;
  for (const taskId of board.order) {
    const record = await tx.doc(TaskRecordDoc, conversationId, taskId, null);
    if (isTaskActiveStatus(record.status)) active += 1;
  }
  return active;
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
  for (const record of snapshots) {
    if (record !== undefined) records.push({ ...record });
  }
  return records;
}

export async function getConversationTask(
  reader: DocumentReader,
  conversationId: ConversationId,
  taskId: string,
  context: Context,
): Promise<BackgroundTaskRecord | undefined> {
  const record = await reader.snapshot(TaskRecordDoc, conversationId, taskId, context);
  return record === undefined ? undefined : { ...record };
}

export async function hasActiveTasks(
  reader: DocumentReader,
  conversationId: ConversationId,
  context: Context,
): Promise<boolean> {
  const records = await listConversationTasks(reader, conversationId, context);
  return records.some((record) => isTaskActiveStatus(record.status));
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
      return record.cancelReason === "user" ? "cancelled by user" : "cancelled";
    case "interrupted":
      return record.error ?? LOST_TASK_HANDLE_DETAIL;
  }
}

export function resolveTaskId(
  records: readonly BackgroundTaskRecord[],
  rawId: string,
): TaskIdResolution {
  const needle = rawId.trim();
  if (needle === "") return { kind: "not_found" };

  const exact = records.find((record) => record.id === needle);
  if (exact !== undefined) return { kind: "match", record: exact };

  const lower = needle.toLowerCase();
  const exactInsensitive = records.filter((record) => record.id.toLowerCase() === lower);
  if (exactInsensitive.length === 1 && exactInsensitive[0] !== undefined) {
    return { kind: "match", record: exactInsensitive[0] };
  }

  const matches = records.filter((record) => {
    const idLower = record.id.toLowerCase();
    if (idLower.startsWith(lower)) return true;
    if (idLower.startsWith("task-")) {
      return idLower.slice("task-".length).startsWith(lower);
    }
    return false;
  });

  if (matches.length === 1 && matches[0] !== undefined) {
    return { kind: "match", record: matches[0] };
  }
  if (matches.length > 1) {
    return { kind: "ambiguous", matches };
  }
  return { kind: "not_found" };
}
