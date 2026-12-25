import { stat } from "node:fs/promises";
import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationHandle,
  type ConversationId,
  defineTask,
  type NextTaskState,
  type RunningTask,
  type Task,
  type TaskId,
  type TaskRuntime,
  type Tx,
} from "@earendil-works/pi-durable";
import type { PowerShellToolOptions } from "@earendil-works/pi-durable/tools";
import {
  BackgroundTaskId,
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  TASK_NOTIFICATION_ENTRY_KIND,
  type TaskCancelReason,
  type TaskNotification,
} from "@eevee/protocol";
import {
  BACKGROUND_SHELL_TASK_NAME,
  type BackgroundShellCheckpoint,
  type BackgroundShellInput,
  backgroundTaskRecordFromTask,
  describeTaskOutcome,
  isTaskActiveStatus,
  LOST_TASK_HANDLE_DETAIL,
  type ShellResult,
  ShellTaskCountsDoc,
  type ShellTaskCountsDocValue,
  scanTaskRecords,
} from "./docs.ts";
import { readOutputFileSlice } from "./output.ts";
import { DEFAULT_MAX_LOG_BYTES, ShellRun, TaskLogWriter } from "./shell-run.ts";

const DEFAULT_MAX_ACTIVE_PER_CONVERSATION = 8;
const DEFAULT_MAX_ACTIVE_TOTAL = 32;
const QUEUE_RETRY_MS = 500;
const NOTIFICATION_TAIL_BYTES = 8192;

export type TaskCompletionNotice = {
  readonly conversationId: ConversationId;
  readonly content: string;
  readonly data: TaskNotification;
  readonly requestId: string;
};

export type TaskCompletionNotifier = (
  tx: Tx,
  conversation: ConversationHandle,
  notice: TaskCompletionNotice,
) => void | Promise<void>;

export type ShellTaskDeps = {
  readonly logPath?: (conversationId: ConversationId, taskId: BackgroundTaskId) => string;
  readonly maxLogBytes?: number;
  readonly maxActivePerConversation?: number;
  readonly maxActiveTotal?: number;
  readonly powerShell?: boolean | PowerShellToolOptions;
  readonly notifyCompletion?: TaskCompletionNotifier;
  readonly slots?: ShellSlotCoordinator;
  readonly runs?: Map<number, ShellRun>;
  readonly getHarness?: () => object;
};

export type BackgroundShellTask = Task<
  BackgroundShellInput,
  BackgroundShellCheckpoint,
  ShellResult,
  object
>;

function clampPositiveInt(value: number | undefined, fallback: number, minimum = 1): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.floor(value));
}

export class ShellSlotCoordinator {
  readonly maxPerConversation: number;
  readonly maxTotal: number;
  readonly #active = new Map<number, ConversationId>();

  constructor(options: { readonly maxPerConversation?: number; readonly maxTotal?: number } = {}) {
    this.maxPerConversation = clampPositiveInt(
      options.maxPerConversation,
      DEFAULT_MAX_ACTIVE_PER_CONVERSATION,
    );
    this.maxTotal = clampPositiveInt(options.maxTotal, DEFAULT_MAX_ACTIVE_TOTAL);
  }

  activeCount(conversationId?: ConversationId): number {
    if (conversationId === undefined) return this.#active.size;
    let count = 0;
    for (const id of this.#active.values()) if (id === conversationId) count += 1;
    return count;
  }

  hasCapacity(conversationId: ConversationId): boolean {
    return (
      this.activeCount(conversationId) < this.maxPerConversation &&
      this.#active.size < this.maxTotal
    );
  }

  tryAcquire(taskId: number, conversationId: ConversationId): boolean {
    if (this.#active.has(taskId)) return true;
    if (!this.hasCapacity(conversationId)) return false;
    this.#active.set(taskId, conversationId);
    return true;
  }

  release(taskId: number): void {
    this.#active.delete(taskId);
  }
}

const outputSubscribers = new Map<number, Set<() => void>>();

export function subscribeTaskOutput(taskId: number, listener: () => void): () => void {
  let listeners = outputSubscribers.get(taskId);
  if (listeners === undefined) {
    listeners = new Set();
    outputSubscribers.set(taskId, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) outputSubscribers.delete(taskId);
  };
}

export function notifyTaskOutput(taskId: number): void {
  const listeners = outputSubscribers.get(taskId);
  if (listeners === undefined) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {}
  }
}

const abortReasons = new WeakMap<object, Map<number, TaskCancelReason>>();

function takeAbortReason(harness: object | undefined, taskId: number): TaskCancelReason {
  const reasons = harness === undefined ? undefined : abortReasons.get(harness);
  const reason = reasons?.get(taskId) ?? "abort";
  reasons?.delete(taskId);
  return reason;
}

export async function abortBackgroundTask(
  harness: { abortTask(id: TaskId, context: Context): Promise<unknown> },
  taskId: TaskId,
  reason: TaskCancelReason,
  context: Context,
): Promise<void> {
  const reasons = abortReasons.get(harness) ?? new Map<number, TaskCancelReason>();
  abortReasons.set(harness, reasons);
  reasons.set(taskId, reason);
  if ((await harness.abortTask(taskId, context)) === "terminal") reasons.delete(taskId);
}

export async function abortActiveBackgroundTasks(
  harness: {
    abortTask(id: TaskId, context: Context): Promise<unknown>;
    waitForTask(id: TaskId, context: Context): Promise<unknown>;
  },
  reason: TaskCancelReason,
  context: Context,
): Promise<number> {
  const tasks = await scanTaskRecords(
    harness as never,
    { kind: BACKGROUND_SHELL_TASK_NAME, order: "ascending" },
    context,
  );
  const active = tasks.filter(
    (task) =>
      task.kind === BACKGROUND_SHELL_TASK_NAME &&
      task.background &&
      task.state.status !== "terminal" &&
      task.state.status !== "completing",
  );
  await Promise.allSettled(
    active.map(async (task) => {
      await abortBackgroundTask(harness, task.id, reason, context);
      await harness.waitForTask(task.id, context);
    }),
  );
  return active.length;
}

async function fileSize(path: string | undefined): Promise<number | undefined> {
  if (path === undefined) return undefined;
  try {
    return (await stat(path)).size;
  } catch {
    return undefined;
  }
}

async function readLogTail(path: string | undefined): Promise<string> {
  if (path === undefined) return "";
  try {
    return (await readOutputFileSlice(path, { mode: "tail", bytes: NOTIFICATION_TAIL_BYTES })).text;
  } catch {
    return "";
  }
}

function buildCompletionNotice(
  record: BackgroundTaskRecord,
  tail: string,
  logBytes?: number,
): string {
  const headline =
    record.status === "cancelled" && record.cancelReason === "user"
      ? `Background task ${record.id} was cancelled by the user.`
      : record.status === "interrupted"
        ? `Background task ${record.id}: ${describeTaskOutcome(record)}`
        : `Background task ${record.id} ${describeTaskOutcome(record)}.`;

  const lines = [headline, `Command: ${record.command}`];
  if (record.logPath !== undefined) {
    lines.push(
      `Log: ${record.logPath}${logBytes === undefined ? "" : ` (${logBytes} bytes at recovery)`}`,
    );
  }
  if (record.logTruncated === true) {
    lines.push("Warning: output exceeded the background log size limit and was truncated.");
  }
  if (record.logError !== undefined) {
    lines.push(`Warning: log write failed (${record.logError}).`);
  }
  if (tail !== "") {
    lines.push("", "Output (tail):", tail);
  }
  return lines.join("\n");
}

function previewRecord(
  task: RunningTask<BackgroundShellInput, BackgroundShellCheckpoint, ShellResult>,
  result: ShellResult,
  now: number,
): BackgroundTaskRecord {
  return {
    id: BackgroundTaskId.from(task.id),
    shell: task.input.shell,
    command: task.input.command,
    ...(task.input.cwd === undefined ? {} : { cwd: task.input.cwd }),
    status: result.status,
    ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
    ...(result.error === undefined ? {} : { error: result.error }),
    ...(result.logPath === undefined ? {} : { logPath: result.logPath }),
    ...(result.logTruncated === undefined ? {} : { logTruncated: result.logTruncated }),
    ...(result.logError === undefined ? {} : { logError: result.logError }),
    ...(result.cancelReason === undefined ? {} : { cancelReason: result.cancelReason }),
    startedAt: task.startedAt ?? now,
    ...(result.lastOutputAt === undefined ? {} : { lastOutputAt: result.lastOutputAt }),
    endedAt: now,
  };
}

const FAILED_TASK_STATUSES: ReadonlySet<string> = new Set(["failed", "timed_out", "interrupted"]);

async function scanConversationTaskCounts(
  tx: Tx,
  conversationId: ConversationId,
  current: { readonly id: number; readonly status: BackgroundTaskStatus },
): Promise<ShellTaskCountsDocValue> {
  let activeTasks = 0;
  let failedTasks = 0;
  let cursor: Parameters<typeof tx.scanTasks>[2];
  do {
    const page = await tx.scanTasks(
      { conversationId, kind: BACKGROUND_SHELL_TASK_NAME, order: "ascending" },
      256,
      cursor,
    );
    for (const task of page.items) {
      if (
        task.conversationId !== conversationId ||
        task.kind !== BACKGROUND_SHELL_TASK_NAME ||
        !task.background
      ) {
        continue;
      }
      const status =
        task.id === current.id ? current.status : backgroundTaskRecordFromTask(task).status;
      if (isTaskActiveStatus(status)) activeTasks += 1;
      if (FAILED_TASK_STATUSES.has(status)) failedTasks += 1;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return { activeTasks, failedTasks };
}

async function writeConversationTaskCounts(
  tx: Tx,
  conversationId: ConversationId,
  counts: ShellTaskCountsDocValue,
): Promise<void> {
  const doc = await tx.doc(ShellTaskCountsDoc, conversationId);
  doc.activeTasks = counts.activeTasks;
  doc.failedTasks = counts.failedTasks;
}

type ShellRuntime = TaskRuntime<
  BackgroundShellInput,
  BackgroundShellCheckpoint,
  ShellResult,
  object
>;

function runKeyOf(input: BackgroundShellInput, taskId: TaskId): number {
  return input.adopted?.toolTaskId ?? taskId;
}

type TerminalCommitOptions = {
  readonly runtime: ShellRuntime;
  readonly context: Context;
  readonly task: RunningTask<BackgroundShellInput, BackgroundShellCheckpoint, ShellResult>;
  readonly result: ShellResult;
  readonly tail: string;
  readonly logBytes?: number;
  readonly abort: boolean;
  readonly notifyCompletion?: TaskCompletionNotifier;
};

async function commitShellTerminal(options: TerminalCommitOptions): Promise<void> {
  const { runtime, context, task, result, abort } = options;
  const input = task.input;
  const taskId = BackgroundTaskId.from(runtime.taskId);
  const deliver =
    result.status !== "cancelled" ||
    result.cancelReason === "user" ||
    result.cancelReason === "shutdown";
  const record = previewRecord(task, result, runtime.now());
  const conversation = deliver
    ? await runtime.conversation(runtime.conversationId, context)
    : undefined;
  const data: TaskNotification = {
    taskId,
    command: input.command,
    status: result.status,
    ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
    ...(result.error === undefined ? {} : { error: result.error }),
    ...(result.cancelReason === undefined ? {} : { cancelReason: result.cancelReason }),
    ...(result.status === "interrupted" && result.logPath !== undefined
      ? { logPath: result.logPath }
      : {}),
    ...(result.status === "interrupted" && options.logBytes !== undefined
      ? { logBytes: options.logBytes }
      : {}),
  };
  const content = buildCompletionNotice(
    record,
    options.tail,
    result.status === "interrupted" ? options.logBytes : undefined,
  );
  const requestId = `eevee.task.done:${taskId}`;
  const terminalState: NextTaskState<BackgroundShellCheckpoint, ShellResult> = abort
    ? {
        status: "terminal",
        outcome: {
          status: "aborted",
          ...(result.cancelReason === undefined ? {} : { reason: result.cancelReason }),
          result,
        },
      }
    : { status: "terminal", outcome: { status: "completed", result } };

  await runtime.commit(async (tx) => {
    const counts = await scanConversationTaskCounts(tx, runtime.conversationId, {
      id: runtime.taskId as number,
      status: result.status,
    });
    if (conversation !== undefined) {
      if (options.notifyCompletion !== undefined) {
        await options.notifyCompletion(tx, conversation, {
          conversationId: runtime.conversationId,
          content,
          data,
          requestId,
        });
      } else {
        await conversation.admit(tx, {
          type: "input",
          content,
          whenBusy: "steer",
          onAbort: "keep",
          requestId,
          entry: { kind: TASK_NOTIFICATION_ENTRY_KIND, data },
        });
      }
    }
    await writeConversationTaskCounts(tx, runtime.conversationId, counts);
    return terminalState;
  }, context);
}

export function createBackgroundShellTask(options: ShellTaskDeps = {}): BackgroundShellTask {
  const slots =
    options.slots ??
    new ShellSlotCoordinator({
      ...(options.maxActivePerConversation === undefined
        ? {}
        : { maxPerConversation: options.maxActivePerConversation }),
      ...(options.maxActiveTotal === undefined ? {} : { maxTotal: options.maxActiveTotal }),
    });
  const maxLogBytes = clampPositiveInt(options.maxLogBytes, DEFAULT_MAX_LOG_BYTES);
  const runs = options.runs ?? new Map<number, ShellRun>();
  const programs = typeof options.powerShell === "object" ? options.powerShell.programs : undefined;
  const notify =
    options.notifyCompletion === undefined ? {} : { notifyCompletion: options.notifyCompletion };
  const logPathOf = (conversationId: ConversationId, taskId: TaskId) =>
    options.logPath?.(conversationId, BackgroundTaskId.from(taskId));

  const commitCounts = (
    runtime: ShellRuntime,
    status: BackgroundTaskStatus,
    next: NextTaskState<BackgroundShellCheckpoint, ShellResult>,
    context: Context,
  ) =>
    runtime.commit(async (tx) => {
      const counts = await scanConversationTaskCounts(tx, runtime.conversationId, {
        id: runtime.taskId,
        status,
      });
      await writeConversationTaskCounts(tx, runtime.conversationId, counts);
      return next;
    }, context);

  const supervise = async (
    run: ShellRun,
    task: RunningTask<BackgroundShellInput, BackgroundShellCheckpoint, ShellResult>,
    runtime: ShellRuntime,
    context: Context,
  ) => {
    const result = await run.done;
    if (runtime.signal.aborted) return;
    const tail = result.status === "cancelled" ? "" : await readLogTail(result.logPath);
    await commitShellTerminal({ runtime, context, task, result, tail, abort: false, ...notify });
    runs.delete(runKeyOf(task.input, runtime.taskId));
  };

  return defineTask<BackgroundShellInput, BackgroundShellCheckpoint, ShellResult>({
    name: BACKGROUND_SHELL_TASK_NAME,
    version: 1,
    initial: ({ adopted }) =>
      adopted === undefined
        ? { phase: "queued", enqueuedAt: Date.now() }
        : { phase: "run", spawned: true, logPath: adopted.logPath },
    phases: {
      run: async (task, runtime, context) => {
        const { checkpoint } = task.state;
        const run = runs.get(runKeyOf(task.input, runtime.taskId));
        if (run !== undefined) {
          run.follow(runtime.signal);
          run.claim(() => notifyTaskOutput(runtime.taskId));
          await commitCounts(runtime, "running", { status: "running", checkpoint }, context);
          await supervise(run, task, runtime, context);
          return;
        }
        const logPath = checkpoint.logPath ?? logPathOf(runtime.conversationId, runtime.taskId);
        const logBytes = await fileSize(logPath);
        await commitShellTerminal({
          runtime,
          context,
          task,
          result: {
            status: "interrupted",
            error: LOST_TASK_HANDLE_DETAIL,
            ...(logPath === undefined ? {} : { logPath }),
          },
          tail: "",
          ...(logBytes === undefined ? {} : { logBytes }),
          abort: false,
          ...notify,
        });
      },
      queued: async (task, runtime, context) => {
        const { conversationId, taskId } = runtime;
        if (!slots.tryAcquire(taskId, conversationId)) {
          await commitCounts(
            runtime,
            "queued",
            {
              status: "sleeping",
              until: runtime.now() + QUEUE_RETRY_MS,
              checkpoint: task.state.checkpoint,
            },
            context,
          );
          return;
        }
        const logPath = logPathOf(conversationId, taskId);
        const log = logPath === undefined ? undefined : new TaskLogWriter(logPath, maxLogBytes);
        let started = false;
        try {
          await log?.open();
          await commitCounts(
            runtime,
            "running",
            {
              status: "running",
              checkpoint: {
                phase: "run",
                spawned: true,
                ...(logPath === undefined ? {} : { logPath }),
              },
            },
            context,
          );
          const env = await runtime.env(context);
          if (env === undefined) {
            await commitShellTerminal({
              runtime,
              context,
              task,
              result: { status: "failed", error: "No execution environment is configured" },
              tail: "",
              abort: false,
              ...notify,
            });
            return;
          }
          if (runtime.signal.aborted) return;
          const run = new ShellRun(
            {
              env,
              input: task.input,
              ...(programs === undefined ? {} : { programs }),
              ...(log === undefined ? {} : { log }),
              onOutput: () => notifyTaskOutput(taskId),
            },
            context,
          );
          started = true;
          runs.set(taskId, run);
          run.follow(runtime.signal);
          await supervise(run, task, runtime, context);
        } finally {
          if (!started) await log?.close();
          slots.release(taskId);
        }
      },
    },
    abort: async (task, runtime, context) => {
      const runKey = runKeyOf(task.input, runtime.taskId);
      const run = runs.get(runKey);
      run?.claim(() => notifyTaskOutput(runtime.taskId));
      run?.abort();
      const stopped = await run?.done;
      runs.delete(runKey);
      slots.release(runKey);
      const { checkpoint } = task.state;
      const logPath =
        stopped?.logPath ?? (checkpoint.phase === "run" ? checkpoint.logPath : undefined);
      const { exitCode: _exitCode, error: _error, ...log } = stopped ?? {};
      await commitShellTerminal({
        runtime,
        context,
        task,
        result: {
          ...log,
          status: "cancelled",
          cancelReason: takeAbortReason(options.getHarness?.(), runtime.taskId),
          ...(logPath === undefined ? {} : { logPath }),
        },
        tail: await readLogTail(logPath),
        abort: true,
        ...notify,
      });
    },
  });
}
