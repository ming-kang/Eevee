import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationHandle,
  type ConversationId,
  defineSignal,
  defineTask,
  type NextTaskState,
  type RunningTask,
  type Task,
  type TaskId,
  type TaskRuntime,
  type Tx,
} from "@earendil-works/pi-durable";
import type { BashToolOptions, PowerShellToolOptions } from "@earendil-works/pi-durable/tools";
import { int, obj } from "@earendil-works/pi-schema";
import {
  BackgroundTaskId,
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  TASK_NOTIFICATION_ENTRY_KIND,
  type TaskCancelReason,
  type TaskNotification,
} from "@eevee/protocol";
import { errorMessage } from "../../shared/guards.ts";
import { alignUtf8End } from "../../shared/truncate.ts";
import {
  BACKGROUND_SHELL_TASK_NAME,
  type BackgroundShellCheckpoint,
  type BackgroundShellInput,
  backgroundTaskRecordFromTask,
  describeTaskOutcome,
  durableTaskIdOf,
  isTaskActiveStatus,
  LOST_TASK_HANDLE_DETAIL,
  type ShellResult,
  ShellTaskCountsDoc,
  type ShellTaskCountsDocValue,
  scanTaskRecords,
} from "./docs.ts";
import { readOutputFileSlice, type TaskLogStatus } from "./output.ts";

const DEFAULT_MAX_LOG_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_ACTIVE_PER_CONVERSATION = 8;
const DEFAULT_MAX_ACTIVE_TOTAL = 32;
const QUEUE_RETRY_MS = 500;
const NOTIFICATION_TAIL_BYTES = 8192;

const POWERSHELL_UTF8 = "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}";
const POWERSHELL_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-Command",
] as const;

export const ShellDone = defineSignal({
  name: "eevee.shell-done",
  version: 1,
  schema: obj({ taskId: int() }),
});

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
  readonly bash?: BashToolOptions;
  readonly notifyCompletion?: TaskCompletionNotifier;
  readonly slots?: ShellSlotCoordinator;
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

export class TaskLogWriter {
  readonly path: string;
  readonly maxBytes: number;
  #stream: WriteStream | undefined;
  #queue: Buffer[] = [];
  #pumping = false;
  #closing = false;
  #truncated = false;
  #error: string | undefined;
  #written = 0;
  #dropped = 0;
  #waiters: Array<() => void> = [];

  constructor(path: string, maxBytes: number) {
    this.path = path;
    this.maxBytes = maxBytes;
  }

  async open(): Promise<void> {
    try {
      await mkdir(dirname(this.path), { recursive: true });
      const stream = createWriteStream(this.path, { flags: "w", highWaterMark: 256 * 1024 });
      stream.on("error", (error) => {
        this.#error ??= errorMessage(error);
      });
      this.#stream = stream;
    } catch (error) {
      this.#error ??= errorMessage(error);
    }
  }

  write(text: string): void {
    if (text.length === 0) return;
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length === 0) return;
    if (this.#written + bytes.length <= this.maxBytes) {
      this.#written += bytes.length;
      this.#enqueue(bytes);
      return;
    }
    const remaining = Math.max(0, this.maxBytes - this.#written);
    if (remaining > 0) {
      const end = alignUtf8End(bytes, remaining);
      if (end > 0) {
        const prefix = bytes.subarray(0, end);
        this.#written += prefix.length;
        this.#enqueue(prefix);
      }
    }
    this.#truncated = true;
    this.#dropped += bytes.length;
  }

  #enqueue(chunk: Buffer): void {
    if (this.#closing || this.#stream === undefined) return;
    this.#queue.push(chunk);
    this.#pump();
  }

  #pump(): void {
    if (this.#pumping) return;
    this.#pumping = true;
    void (async () => {
      while (this.#queue.length > 0) {
        const chunk = this.#queue.shift();
        if (chunk === undefined) break;
        const stream = this.#stream;
        if (stream === undefined || stream.destroyed) break;
        const flushed = stream.write(chunk);
        if (!flushed) {
          await new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              stream.off("drain", finish);
              stream.off("error", finish);
              stream.off("close", finish);
              resolve();
            };
            stream.on("drain", finish);
            stream.on("error", finish);
            stream.on("close", finish);
          });
        }
      }
      this.#pumping = false;
      if (this.#queue.length > 0) {
        this.#pump();
        return;
      }
      for (const waiter of this.#waiters.splice(0)) waiter();
    })();
  }

  #drained(): Promise<void> {
    if (!this.#pumping && this.#queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  status(): TaskLogStatus {
    return {
      logTruncated: this.#truncated,
      ...(this.#error === undefined ? {} : { logError: this.#error }),
      ...(this.#dropped > 0 ? { droppedBytes: this.#dropped } : {}),
    };
  }

  async close(): Promise<TaskLogStatus> {
    this.#closing = true;
    await this.#drained();
    const stream = this.#stream;
    this.#stream = undefined;
    if (stream !== undefined && !stream.destroyed) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          stream.off("finish", done);
          stream.off("error", onError);
          resolve();
        };
        const onError = (error: unknown) => {
          this.#error ??= errorMessage(error);
          done();
        };
        const timer = setTimeout(() => {
          stream.destroy();
          done();
        }, 500);
        timer.unref?.();
        stream.once("finish", done);
        stream.once("error", onError);
        stream.end();
      });
    }
    return this.status();
  }
}

const abortReasons = new Map<number, TaskCancelReason>();

export async function abortBackgroundTask(
  source: { abortTask(id: TaskId, context: Context): Promise<unknown> },
  taskId: TaskId | BackgroundTaskId,
  reason: TaskCancelReason,
  context: Context,
): Promise<void> {
  const durable = typeof taskId === "number" ? (taskId as TaskId) : durableTaskIdOf(taskId);
  abortReasons.set(durable, reason);
  const result = await source.abortTask(durable, context);
  if (result === "terminal" || result === "not_found") abortReasons.delete(durable);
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

export function buildPowerShellCommands(
  script: string,
  options: boolean | PowerShellToolOptions | undefined,
): readonly (readonly string[])[] {
  const programs =
    typeof options === "object" && options !== null && options.programs !== undefined
      ? options.programs
      : ["pwsh", "powershell"];
  const fullScript = `${POWERSHELL_UTF8}\n${script}`;
  return programs.map((program) => [program, ...POWERSHELL_ARGS, fullScript]);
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

type TerminalCommitOptions = {
  readonly runtime: TaskRuntime<
    BackgroundShellInput,
    BackgroundShellCheckpoint,
    ShellResult,
    object
  >;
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
  const notifyAllowed =
    deliver && result.status !== "cancelled"
      ? true
      : deliver && (result.cancelReason === "user" || result.cancelReason === "shutdown");
  const conversation = notifyAllowed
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

  let signaled = false;
  await runtime.commit(async (tx) => {
    const counts = await scanConversationTaskCounts(tx, runtime.conversationId, {
      id: runtime.taskId as number,
      status: result.status,
    });
    if (input.notifyToolTaskId !== undefined) {
      const signalResult = await tx.signal(
        input.notifyToolTaskId as TaskId,
        ShellDone,
        input.notifyKey ?? "done",
        { taskId: runtime.taskId as number },
      );
      if (signalResult === "delivered" || signalResult === "duplicate") signaled = true;
    }
    if (!signaled && conversation !== undefined) {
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
  const activeWriters = new Map<number, TaskLogWriter>();
  const closedLogStatus = new Map<number, TaskLogStatus>();

  const logPathOf = (conversationId: ConversationId, taskId: BackgroundTaskId) =>
    options.logPath?.(conversationId, taskId);

  return defineTask<BackgroundShellInput, BackgroundShellCheckpoint, ShellResult>({
    name: BACKGROUND_SHELL_TASK_NAME,
    version: 1,
    initial: () => ({ phase: "queued", enqueuedAt: Date.now() }),
    phases: {
      run: async (task, runtime, context) => {
        slots.release(runtime.taskId);
        const taskId = BackgroundTaskId.from(runtime.taskId);
        const checkpoint = task.state.checkpoint;
        const logPath = checkpoint.logPath ?? logPathOf(runtime.conversationId, taskId);
        const result: ShellResult = {
          status: "interrupted",
          error: LOST_TASK_HANDLE_DETAIL,
          ...(logPath === undefined ? {} : { logPath }),
        };
        const logBytes = await fileSize(logPath);
        await commitShellTerminal({
          runtime,
          context,
          task,
          result,
          tail: "",
          ...(logBytes === undefined ? {} : { logBytes }),
          abort: false,
          ...(options.notifyCompletion === undefined
            ? {}
            : { notifyCompletion: options.notifyCompletion }),
        });
      },
      queued: async (task, runtime, context) => {
        const { conversationId } = runtime;
        const taskId = BackgroundTaskId.from(runtime.taskId);
        const checkpoint = task.state.checkpoint;
        const logPath = logPathOf(conversationId, taskId);

        if (!slots.tryAcquire(runtime.taskId, conversationId)) {
          await runtime.commit(async (tx) => {
            const counts = await scanConversationTaskCounts(tx, conversationId, {
              id: runtime.taskId as number,
              status: "queued",
            });
            await writeConversationTaskCounts(tx, conversationId, counts);
            return {
              status: "sleeping" as const,
              until: runtime.now() + QUEUE_RETRY_MS,
              checkpoint: { phase: "queued" as const, enqueuedAt: checkpoint.enqueuedAt },
            };
          }, context);
          return;
        }

        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          slots.release(runtime.taskId);
        };

        try {
          const spawnedCheckpoint: BackgroundShellCheckpoint = {
            phase: "run",
            spawned: true,
            ...(logPath === undefined ? {} : { logPath }),
          };
          await runtime.commit(async (tx) => {
            const counts = await scanConversationTaskCounts(tx, conversationId, {
              id: runtime.taskId as number,
              status: "running",
            });
            await writeConversationTaskCounts(tx, conversationId, counts);
            return { status: "running" as const, checkpoint: spawnedCheckpoint };
          }, context);
          const env = await runtime.env(context);
          if (env === undefined) {
            await commitShellTerminal({
              runtime,
              context,
              task,
              result: { status: "failed", error: "No execution environment is configured" },
              tail: "",
              abort: false,
              ...(options.notifyCompletion === undefined
                ? {}
                : { notifyCompletion: options.notifyCompletion }),
            });
            return;
          }
          const writer =
            logPath === undefined ? undefined : new TaskLogWriter(logPath, maxLogBytes);
          if (writer !== undefined) {
            activeWriters.set(runtime.taskId, writer);
            await writer.open();
          }
          let lastOutputAt: number | undefined;
          const input = task.input;
          const execEnv: Record<string, string> = { ...(input.env ?? {}) };
          const onOutput = (text: string) => {
            if (text.length === 0) return;
            lastOutputAt = Date.now();
            writer?.write(text);
            notifyTaskOutput(runtime.taskId);
          };
          const baseExec = {
            ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
            env:
              input.shell === "powershell"
                ? { POWERSHELL_TELEMETRY_OPTOUT: "1", ...execEnv }
                : execEnv,
            inheritEnv: input.inheritEnv ?? true,
            ...(input.timeout === undefined ? {} : { timeout: input.timeout }),
            onOutput,
          };

          let result: ShellResult;
          try {
            const commands: readonly (string | readonly string[])[] =
              input.shell === "powershell"
                ? buildPowerShellCommands(input.command, options.powerShell)
                : [input.command];
            let execResult: Awaited<ReturnType<typeof env.exec>> | undefined;
            for (const command of commands) {
              execResult = await env.exec(command, baseExec, context);
              if (execResult.ok || execResult.error.code !== "spawn_error") break;
            }
            if (runtime.signal.aborted) {
              const status = await writer?.close();
              if (status !== undefined) closedLogStatus.set(runtime.taskId, status);
              activeWriters.delete(runtime.taskId);
              return;
            }
            if (execResult === undefined) {
              result = { status: "failed", error: "No command to run" };
            } else if (execResult.ok) {
              const exitCode = execResult.value.exitCode;
              result = {
                status: exitCode === 0 ? "completed" : "failed",
                exitCode,
                ...(logPath === undefined ? {} : { logPath }),
              };
            } else {
              const code = execResult.error.code;
              const status: ShellResult["status"] =
                code === "timeout" ? "timed_out" : code === "aborted" ? "cancelled" : "failed";
              const error =
                status === "timed_out" && input.timeout !== undefined
                  ? `timeout:${input.timeout}`
                  : execResult.error.message;
              result = {
                status,
                ...(status === "cancelled" ? { cancelReason: "abort" as const } : {}),
                error,
                ...(logPath === undefined ? {} : { logPath }),
              };
            }
          } catch (error) {
            if (runtime.signal.aborted) {
              const status = await writer?.close();
              if (status !== undefined) closedLogStatus.set(runtime.taskId, status);
              activeWriters.delete(runtime.taskId);
              return;
            }
            result = { status: "failed", error: errorMessage(error) };
          }

          activeWriters.delete(runtime.taskId);
          const logStatus = (await writer?.close()) ?? { logTruncated: false };
          const logBytes = await fileSize(logPath);
          const finalResult: ShellResult = {
            ...result,
            ...(logPath === undefined ? {} : { logPath }),
            ...(logStatus.logTruncated ? { logTruncated: true } : {}),
            ...(logStatus.logError === undefined ? {} : { logError: logStatus.logError }),
            ...(logStatus.droppedBytes === undefined
              ? {}
              : { droppedBytes: logStatus.droppedBytes }),
            ...(lastOutputAt === undefined ? {} : { lastOutputAt }),
          };
          const tail = result.status === "cancelled" ? "" : await readLogTail(logPath);
          await commitShellTerminal({
            runtime,
            context,
            task,
            result: finalResult,
            tail,
            ...(logBytes === undefined ? {} : { logBytes }),
            abort: false,
            ...(options.notifyCompletion === undefined
              ? {}
              : { notifyCompletion: options.notifyCompletion }),
          });
        } finally {
          release();
        }
      },
    },
    abort: async (task, runtime, context) => {
      slots.release(runtime.taskId);
      const reason = abortReasons.get(runtime.taskId) ?? "abort";
      abortReasons.delete(runtime.taskId);
      const taskId = BackgroundTaskId.from(runtime.taskId);
      const checkpoint = task.state.checkpoint;
      const logPath =
        (checkpoint.phase === "run" ? checkpoint.logPath : undefined) ??
        logPathOf(runtime.conversationId, taskId);
      const writer = activeWriters.get(runtime.taskId);
      activeWriters.delete(runtime.taskId);
      const logStatus = (writer === undefined ? undefined : await writer.close()) ??
        closedLogStatus.get(runtime.taskId) ?? { logTruncated: false };
      closedLogStatus.delete(runtime.taskId);
      const spawned = checkpoint.phase === "run";
      const result: ShellResult = {
        status: "cancelled",
        cancelReason: reason,
        ...(spawned && logPath !== undefined ? { logPath } : {}),
        ...(logStatus.logTruncated ? { logTruncated: true } : {}),
        ...(logStatus.logError === undefined ? {} : { logError: logStatus.logError }),
        ...(logStatus.droppedBytes === undefined ? {} : { droppedBytes: logStatus.droppedBytes }),
      };
      const tail = spawned ? await readLogTail(logPath) : "";
      const logBytes = spawned ? await fileSize(logPath) : undefined;
      await commitShellTerminal({
        runtime,
        context,
        task,
        result,
        tail,
        ...(logBytes === undefined ? {} : { logBytes }),
        abort: true,
        ...(options.notifyCompletion === undefined
          ? {}
          : { notifyCompletion: options.notifyCompletion }),
      });
    },
  });
}
