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
  readonly mode: "model" | "nested";
};

export type BackgroundShellInput = {
  readonly command: string;
  readonly shell: TaskShell;
  readonly cwd?: string;
  readonly timeout?: number;
  readonly env?: Record<string, string>;
  readonly inheritEnv?: boolean;
  readonly caller?: ShellWaiterRef | { readonly mode: "async"; readonly toolTaskId: TaskId };
  readonly handoffAt?: number;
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
  readonly detached?: boolean;
};

export type BackgroundShellCheckpoint =
  | { readonly phase: "queued"; readonly detached: boolean }
  | { readonly phase: "run"; readonly detached: boolean; readonly logPath?: string };

export type ShellTaskCountsDocValue = {
  activeTaskIds: TaskId[];
  failedTasks: number;
  faultedHandoffs: TaskId[];
};

export const ShellTaskCountsDoc = defineDoc<ShellTaskCountsDocValue>({
  kind: "eevee.task-counts",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ activeTaskIds: [], failedTasks: 0, faultedHandoffs: [] }),
  checkpointWhen: () => true,
});

function hasShellHandoffEvidence(
  value: ShellTaskCountsDocValue | undefined,
  taskId: TaskId,
): boolean {
  return (
    value?.activeTaskIds.includes(taskId) === true ||
    value?.faultedHandoffs.includes(taskId) === true
  );
}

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
  return (
    !input.caller ||
    input.caller.mode === "async" ||
    state.checkpoint?.detached === true ||
    state.outcome?.result?.detached === true
  );
}

export function backgroundTaskRecordFromTask(
  task: TaskRecord<JsonValue, JsonValue, unknown>,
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
  const logPath = result?.logPath ?? (checkpoint?.phase === "run" ? checkpoint.logPath : undefined);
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

export function needsShellHandoffProof(
  task: TaskRecord<JsonValue, JsonValue, unknown>,
  conversationId: ConversationId,
): boolean {
  return (
    isOwnedShellTask(task, conversationId, task.id) &&
    task.input.caller !== undefined &&
    task.input.caller.mode !== "async" &&
    task.state.outcome !== undefined &&
    task.state.outcome.result === undefined
  );
}

const ACTIVE = ["pending", "running", "waiting", "sleeping"] as const;

export async function backgroundTasksByConversationInTx(
  tx: Tx,
  activeOnly: boolean,
  conversationId?: ConversationId,
): Promise<Map<ConversationId, BackgroundTaskRecord[]>> {
  const records = new Map<ConversationId, BackgroundTaskRecord[]>();
  const evidence = new Map<ConversationId, ShellTaskCountsDocValue>();
  for (const status of activeOnly ? ACTIVE : [undefined]) {
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanTasks(
        {
          kind: BACKGROUND_SHELL_TASK_NAME,
          background: true,
          ...(conversationId !== undefined && { conversationId }),
          ...(status !== undefined && { status }),
          order: "ascending",
        },
        256,
        cursor,
      );
      for (const task of page.items) {
        const owner = conversationId ?? task.conversationId;
        if (!isOwnedBackgroundShellTask(task, owner, task.id)) {
          if (!needsShellHandoffProof(task, owner)) continue;
          const counts = evidence.get(owner) ?? (await tx.doc(ShellTaskCountsDoc, owner));
          evidence.set(owner, counts);
          if (!hasShellHandoffEvidence(counts, task.id)) continue;
        }
        const record = backgroundTaskRecordFromTask(task);
        const group = records.get(owner);
        if (group) group.push(record);
        else records.set(owner, [record]);
      }
      cursor = page.next;
    } while (cursor !== undefined);
  }
  if (activeOnly) {
    for (const group of records.values())
      group.sort((a, b) => durableTaskIdOf(a.id) - durableTaskIdOf(b.id));
  }
  return records;
}

export async function pendingTasksInTx(
  tx: Tx,
  conversationId: ConversationId,
): Promise<BackgroundTaskRecord[]> {
  return (
    (await backgroundTasksByConversationInTx(tx, true, conversationId)).get(conversationId) ?? []
  );
}

export function listConversationTasks(
  reader: Pick<Harness, "commit">,
  conversationId: ConversationId,
  context: Context,
  activeOnly = false,
): Promise<BackgroundTaskRecord[]> {
  return reader.commit(async (tx) => {
    const tasks = await backgroundTasksByConversationInTx(tx, activeOnly, conversationId);
    return tasks.get(conversationId) ?? [];
  }, context);
}

export async function getConversationTask(
  reader: Pick<Harness, "getTask" | "snapshot">,
  conversationId: ConversationId,
  taskId: BackgroundTaskId,
  context: Context,
): Promise<BackgroundTaskRecord | undefined> {
  const id = durableTaskIdOf(taskId);
  const task = await reader.getTask(id, context);
  if (!task || !isOwnedShellTask(task, conversationId, id)) return undefined;
  if (!isOwnedBackgroundShellTask(task, conversationId, id)) {
    if (!needsShellHandoffProof(task, conversationId)) return undefined;
    const counts = await reader.snapshot(ShellTaskCountsDoc, conversationId, context);
    if (!hasShellHandoffEvidence(counts, id)) return undefined;
  }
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
