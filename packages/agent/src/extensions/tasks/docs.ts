import type { Context } from "@earendil-works/chord/context";
import type { Draft } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  type ConversationId,
  type Cursor,
  defineDoc,
  type Harness,
  type TaskId,
  type TaskRecord,
  type ToolExecutionApi,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  BackgroundTaskId,
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  FAILED_TASK_STATUSES,
  isActiveTaskStatus as isTaskActiveStatus,
  isTerminalTaskStatus as isTaskTerminalStatus,
  type TaskCancelReason,
  type TaskShell,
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

export type ShellWaiterRef = {
  readonly toolTaskId: TaskId;
  readonly key: string;
  readonly mode: ToolExecutionApi["caller"];
};

export type TaskLogPath = (conversationId: ConversationId, taskId: BackgroundTaskId) => string;

export type ShellEnvironment = () =>
  | {
      readonly revision: string;
      readonly values: Readonly<Record<string, string>>;
    }
  | undefined;

export type BackgroundShellInput = {
  readonly command: string;
  readonly shell: TaskShell;
  readonly cwd?: string;
  readonly timeout?: number;
  readonly envRevision?: string;
  readonly caller?: ShellWaiterRef | { readonly mode: "async"; readonly toolTaskId: TaskId };
  readonly handoffAt?: number;
};

export type ShellResultStatus = "completed" | "failed" | "timed_out" | "interrupted" | "cancelled";

export type ShellResult = {
  readonly status: ShellResultStatus;
  readonly exitCode?: number;
  readonly error?: string;
  readonly cancelReason?: TaskCancelReason;
  readonly logReady?: boolean;
  readonly logTruncated?: boolean;
  readonly logError?: string;
  readonly logBytes?: number;
  readonly lastOutputAt?: number;
  readonly detached?: boolean;
};

export type BackgroundShellCheckpoint =
  | { readonly phase: "queued"; readonly detached: boolean }
  | { readonly phase: "run"; readonly detached: boolean; readonly logReady?: boolean };

export type ShellTaskCountsDocValue = {
  activeTaskIds: TaskId[];
  failedTasks: number;
};

export const ShellTaskCountsDoc = defineDoc<ShellTaskCountsDocValue>({
  kind: "eevee.task-counts",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ activeTaskIds: [], failedTasks: 0 }),
  checkpointWhen: () => true,
});

export function shellTaskCountsOf(value?: ShellTaskCountsDocValue): {
  activeTasks: number;
  failedTasks: number;
} {
  return { activeTasks: value?.activeTaskIds.length ?? 0, failedTasks: value?.failedTasks ?? 0 };
}

export function trackActiveShellTask(counts: Draft<ShellTaskCountsDocValue>, taskId: TaskId): void {
  if (!counts.activeTaskIds.includes(taskId)) counts.activeTaskIds.push(taskId);
}

export function settleActiveShellTask(
  counts: Draft<ShellTaskCountsDocValue>,
  taskId: TaskId,
  status: BackgroundTaskStatus,
): void {
  const index = counts.activeTaskIds.indexOf(taskId);
  if (index === -1) return;
  counts.activeTaskIds.splice(index, 1);
  if (FAILED_TASK_STATUSES.has(status)) counts.failedTasks++;
}

export type BackgroundShellTaskRecord = TaskRecord<
  BackgroundShellInput,
  BackgroundShellCheckpoint,
  ShellResult
>;

export function durableTaskIdOf(taskId: BackgroundTaskId): TaskId {
  return BackgroundTaskId.number(taskId) as TaskId;
}

export function isOwnedShellTask(
  task: TaskRecord<JsonValue, JsonValue, unknown> | undefined,
  conversationId: ConversationId,
  id: TaskId,
): task is BackgroundShellTaskRecord {
  return (
    task?.id === id &&
    task.conversationId === conversationId &&
    task.kind === BACKGROUND_SHELL_TASK_NAME &&
    task.background
  );
}

export function isOwnedBackgroundShellTask(
  task: TaskRecord<JsonValue, JsonValue, unknown> | undefined,
  conversationId: ConversationId,
  id: TaskId,
): task is BackgroundShellTaskRecord {
  if (!isOwnedShellTask(task, conversationId, id)) return false;
  const { state, input } = task;
  if (!input.caller || input.caller.mode === "async") return true;
  // A Pi fault keeps neither the checkpoint nor a Shell result, so it stays visible either way.
  if (state.outcome) return state.outcome.result?.detached ?? !state.outcome.result;
  return state.checkpoint.detached;
}

export function backgroundTaskRecordFromTask(
  task: TaskRecord<JsonValue, JsonValue, unknown>,
  resolveLog?: TaskLogPath,
): BackgroundTaskRecord {
  const { input, state, startedAt, endedAt } = task as BackgroundShellTaskRecord;
  const { outcome, checkpoint } = state;
  const result = outcome?.result;
  let status: BackgroundTaskStatus;
  let error = result?.error;
  let cancelReason = result?.cancelReason;
  if (result) {
    status = result.status;
  } else if (!outcome) {
    status = task.abortRequested
      ? "stopping"
      : checkpoint.phase === "queued"
        ? "queued"
        : "running";
  } else if (outcome.status === "aborted") {
    status = "cancelled";
    cancelReason = outcome.reason as TaskCancelReason | undefined;
  } else {
    status = "failed";
    error = outcome.status === "orphaned" ? outcome.reason : outcome.error.message;
  }
  const logReady = result?.logReady ?? (checkpoint?.phase === "run" && checkpoint.logReady);
  const logPath = logReady
    ? resolveLog?.(task.conversationId, BackgroundTaskId.from(task.id))
    : undefined;
  return {
    id: BackgroundTaskId.from(task.id),
    ...(input.shell === undefined ? {} : { shell: input.shell }),
    command: input.command,
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    status,
    ...(result?.exitCode === undefined ? {} : { exitCode: result.exitCode }),
    ...(error === undefined ? {} : { error }),
    ...(logPath === undefined ? {} : { logPath }),
    ...(result?.logTruncated === undefined ? {} : { logTruncated: result.logTruncated }),
    ...(result?.logError === undefined ? {} : { logError: result.logError }),
    ...(cancelReason === undefined ? {} : { cancelReason }),
    startedAt: startedAt ?? 0,
    ...(result?.lastOutputAt === undefined ? {} : { lastOutputAt: result.lastOutputAt }),
    ...(endedAt === undefined ? {} : { endedAt }),
  };
}

const ACTIVE = ["pending", "running", "waiting", "sleeping"] as const;

export async function* scanBackgroundShellTasks(
  tx: Tx,
  conversationId: ConversationId | undefined,
  activeOnly: boolean,
  order: "ascending" | "descending",
) {
  for (const status of activeOnly ? ACTIVE : [undefined]) {
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanTasks(
        {
          kind: BACKGROUND_SHELL_TASK_NAME,
          background: true,
          ...(conversationId !== undefined && { conversationId }),
          ...(status !== undefined && { status }),
          order,
        },
        256,
        cursor,
      );
      for (const task of page.items)
        if (isOwnedBackgroundShellTask(task, conversationId ?? task.conversationId, task.id))
          yield task;
      cursor = page.next;
    } while (cursor !== undefined);
  }
}

async function backgroundTasksInTx(
  tx: Tx,
  conversationId: ConversationId,
  activeOnly: boolean,
  resolveLog?: TaskLogPath,
): Promise<BackgroundTaskRecord[]> {
  const records: BackgroundTaskRecord[] = [];
  for await (const task of scanBackgroundShellTasks(tx, conversationId, activeOnly, "ascending")) {
    records.push(backgroundTaskRecordFromTask(task, resolveLog));
  }
  return activeOnly
    ? records.sort((a, b) => durableTaskIdOf(a.id) - durableTaskIdOf(b.id))
    : records;
}

export function pendingTasksInTx(
  tx: Tx,
  conversationId: ConversationId,
): Promise<BackgroundTaskRecord[]> {
  return backgroundTasksInTx(tx, conversationId, true);
}

export function listConversationTasks(
  reader: Pick<Harness, "commit">,
  conversationId: ConversationId,
  context: Context,
  activeOnly = false,
  resolveLog?: TaskLogPath,
): Promise<BackgroundTaskRecord[]> {
  return reader.commit(
    (tx) => backgroundTasksInTx(tx, conversationId, activeOnly, resolveLog),
    context,
  );
}

export async function getConversationTask(
  reader: Pick<Harness, "getTask">,
  conversationId: ConversationId,
  taskId: BackgroundTaskId,
  context: Context,
  resolveLog?: TaskLogPath,
): Promise<BackgroundTaskRecord | undefined> {
  const id = durableTaskIdOf(taskId);
  const task = await reader.getTask(id, context);
  return isOwnedBackgroundShellTask(task, conversationId, id)
    ? backgroundTaskRecordFromTask(task, resolveLog)
    : undefined;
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
