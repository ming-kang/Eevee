import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  type ConversationId,
  type Cursor,
  type DocumentReader,
  defineDoc,
  type Harness,
  type Page,
  type TaskId,
  type TaskQuery,
  type TaskRecord,
  type TaskState,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  BackgroundTaskId,
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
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

export type BackgroundShellInput = {
  readonly command: string;
  readonly shell: TaskShell;
  readonly cwd?: string;
  readonly timeout?: number;
  readonly env?: Record<string, string>;
  readonly inheritEnv?: boolean;
  readonly adopted?: { readonly toolTaskId: number; readonly logPath: string };
};

export type ShellResultStatus = "completed" | "failed" | "timed_out" | "interrupted" | "cancelled";

export type ShellResult = {
  readonly status: ShellResultStatus;
  readonly exitCode?: number;
  readonly error?: string;
  readonly cancelReason?: TaskCancelReason;
  readonly logPath?: string;
  readonly logTruncated?: boolean;
  readonly logError?: string;
  readonly droppedBytes?: number;
  readonly logBytes?: number;
  readonly lastOutputAt?: number;
};

export type BackgroundShellCheckpoint =
  | { readonly phase: "queued"; readonly enqueuedAt: number }
  | { readonly phase: "run"; readonly spawned: true; readonly logPath?: string };

export type ShellTaskCountsDocValue = {
  activeTasks: number;
  failedTasks: number;
};

export const ShellTaskCountsDoc = defineDoc<ShellTaskCountsDocValue>({
  kind: "eevee.task-counts",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ activeTasks: 0, failedTasks: 0 }),
  checkpointWhen: () => true,
});

export type BackgroundShellTaskRecord = TaskRecord<
  BackgroundShellInput,
  BackgroundShellCheckpoint,
  ShellResult
>;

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
    task.background === true
  );
}

const TERMINAL_STATUSES = new Set<TaskState<JsonValue, JsonValue>["status"]>([
  "terminal",
  "completing",
]);

export function backgroundTaskRecordFromTask(
  task: TaskRecord<JsonValue, JsonValue, unknown>,
): BackgroundTaskRecord {
  const input = (task.input ?? {}) as Partial<BackgroundShellInput>;
  const state = task.state;
  const checkpoint =
    state.status === "terminal" || state.status === "completing"
      ? undefined
      : (state.checkpoint as BackgroundShellCheckpoint | undefined);
  const outcome = TERMINAL_STATUSES.has(state.status)
    ? (state as { readonly outcome: TaskState<BackgroundShellCheckpoint, ShellResult>["outcome"] })
        .outcome
    : undefined;
  const rawResult =
    outcome !== undefined && outcome.status === "completed" ? outcome.result : undefined;
  const result =
    rawResult !== undefined && typeof rawResult === "object"
      ? (rawResult as ShellResult)
      : outcome !== undefined && outcome.status === "failed" && outcome.result !== undefined
        ? (outcome.result as ShellResult)
        : outcome !== undefined && outcome.status === "aborted" && outcome.result !== undefined
          ? (outcome.result as ShellResult)
          : undefined;

  let status: BackgroundTaskStatus;
  let error: string | undefined;
  let cancelReason: TaskCancelReason | undefined;
  let exitCode: number | undefined;
  if (outcome === undefined) {
    if (task.abortRequested) status = "stopping";
    else if (checkpoint?.phase === "queued") status = "queued";
    else status = "running";
  } else if (result !== undefined && typeof result.status === "string") {
    status = result.status;
    exitCode = result.exitCode;
    error = result.error;
    cancelReason = result.cancelReason;
  } else if (outcome.status === "completed") {
    status = "completed";
  } else if (outcome.status === "aborted") {
    status = "cancelled";
    cancelReason = outcome.reason as TaskCancelReason | undefined;
  } else if (outcome.status === "failed") {
    status = "failed";
    error = outcome.error.message;
  } else if (outcome.status === "orphaned") {
    status = "failed";
    error = outcome.reason;
  } else {
    status = "failed";
    error = outcome.error.message;
  }

  const logPath = result?.logPath ?? (checkpoint?.phase === "run" ? checkpoint.logPath : undefined);
  const lastOutputAt = result?.lastOutputAt;
  const logTruncated = result?.logTruncated;
  const logError = result?.logError;
  const startedAt = task.startedAt ?? 0;
  const endedAt = task.endedAt;

  return {
    id: BackgroundTaskId.from(task.id),
    ...(input.shell === undefined ? {} : { shell: input.shell }),
    command: input.command ?? "",
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    status,
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(error === undefined ? {} : { error }),
    ...(logPath === undefined ? {} : { logPath }),
    ...(logTruncated === undefined ? {} : { logTruncated }),
    ...(logError === undefined ? {} : { logError }),
    ...(cancelReason === undefined ? {} : { cancelReason }),
    startedAt,
    ...(lastOutputAt === undefined ? {} : { lastOutputAt }),
    ...(endedAt === undefined ? {} : { endedAt }),
  };
}

type TaskScanLike = {
  scanTasks?: (
    query: TaskQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: Context,
  ) => Promise<Page<TaskRecord<JsonValue, JsonValue, JsonValue>, Cursor>>;
  commit?: (change: (tx: Tx) => unknown, context: Context) => Promise<unknown>;
};

async function scanAllPages(
  scan: (
    query: TaskQuery,
    limit: number,
    cursor: Cursor | undefined,
  ) => Promise<Page<TaskRecord<JsonValue, JsonValue, JsonValue>, Cursor>>,
  query: TaskQuery,
): Promise<TaskRecord<JsonValue, JsonValue, JsonValue>[]> {
  const items: TaskRecord<JsonValue, JsonValue, JsonValue>[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await scan(query, 256, cursor);
    items.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined);
  return items;
}

export async function scanTaskRecords(
  source: DocumentReader,
  query: TaskQuery,
  context: Context,
): Promise<TaskRecord<JsonValue, JsonValue, JsonValue>[]> {
  const capable = source as unknown as TaskScanLike;
  if (typeof capable.scanTasks === "function") {
    const scan = capable.scanTasks.bind(capable);
    return scanAllPages((q, limit, cursor) => scan(q, limit, cursor, context), query);
  }
  if (typeof capable.commit === "function") {
    const commit = capable.commit.bind(capable);
    let items: TaskRecord<JsonValue, JsonValue, JsonValue>[] = [];
    await commit(async (tx) => {
      items = await scanAllPages((q, limit, cursor) => tx.scanTasks(q, limit, cursor), query);
      return undefined;
    }, context);
    return items;
  }
  return [];
}

export async function pendingTasksInTx(
  tx: Tx,
  conversationId: ConversationId,
): Promise<BackgroundTaskRecord[]> {
  const items = await scanAllPages((q, limit, cursor) => tx.scanTasks(q, limit, cursor), {
    conversationId,
    kind: BACKGROUND_SHELL_TASK_NAME,
    order: "ascending",
  });
  return items
    .filter(
      (task) =>
        task.conversationId === conversationId &&
        task.kind === BACKGROUND_SHELL_TASK_NAME &&
        task.background &&
        task.state.status !== "terminal" &&
        task.state.status !== "completing",
    )
    .map(backgroundTaskRecordFromTask);
}

export async function listConversationTasks(
  reader: DocumentReader,
  conversationId: ConversationId,
  context: Context,
): Promise<BackgroundTaskRecord[]> {
  const items = await scanTaskRecords(
    reader,
    { conversationId, kind: BACKGROUND_SHELL_TASK_NAME, order: "ascending" },
    context,
  );
  return items
    .filter(
      (task) =>
        task.conversationId === conversationId &&
        task.kind === BACKGROUND_SHELL_TASK_NAME &&
        task.background,
    )
    .map(backgroundTaskRecordFromTask);
}

export async function getConversationTask(
  reader: Pick<Harness, "getTask">,
  conversationId: ConversationId,
  taskId: BackgroundTaskId,
  context: Context,
): Promise<BackgroundTaskRecord | undefined> {
  const id = durableTaskIdOf(taskId);
  const task = await reader.getTask(id, context);
  if (!isOwnedBackgroundShellTask(task, conversationId, id)) return undefined;
  return backgroundTaskRecordFromTask(task);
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
