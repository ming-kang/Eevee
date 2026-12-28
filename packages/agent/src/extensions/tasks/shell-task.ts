import { stat } from "node:fs/promises";
import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import {
  type ConversationHandle,
  type ConversationId,
  defineDoc,
  defineTask,
  type Harness,
  type RunningTask,
  type Task,
  type TaskId,
  type TaskRuntime,
  type Tx,
} from "@earendil-works/pi-durable";
import type { BashToolOptions, PowerShellToolOptions } from "@earendil-works/pi-durable/tools";
import {
  BackgroundTaskId,
  type BackgroundTaskRecord,
  TASK_NOTIFICATION_ENTRY_KIND,
  type TaskCancelReason,
  type TaskNotification,
} from "@eevee/protocol";
import { errorMessage } from "../../shared/guards.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../../shared/truncate.ts";
import {
  BACKGROUND_SHELL_TASK_NAME,
  type BackgroundShellCheckpoint,
  type BackgroundShellInput,
  backgroundTaskRecordFromTask,
  describeTaskOutcome,
  isOwnedShellTask,
  LOST_TASK_HANDLE_DETAIL,
  type ShellEnvironment,
  type ShellResult,
  ShellTaskCountsDoc,
  settleActiveShellTask,
  type TaskLogPath,
  trackActiveShellTask,
} from "./docs.ts";
import { readOutputFileSlice } from "./output.ts";
import { ShellAdmission } from "./shell-admission.ts";
import { ShellWaiter } from "./shell-handoff.ts";
import {
  type CreateLogStream,
  DEFAULT_MAX_LOG_BYTES,
  runShell,
  TaskLogWriter,
} from "./shell-run.ts";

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
  readonly logPath?: TaskLogPath;
  readonly shellEnvironment?: ShellEnvironment;
  readonly maxLogBytes?: number;
  readonly bash?: BashToolOptions;
  readonly maxActivePerConversation?: number;
  readonly maxActiveTotal?: number;
  readonly powerShell?: boolean | PowerShellToolOptions;
  readonly notifyCompletion?: TaskCompletionNotifier;
  readonly getHarness?: () => object;
  readonly closing?: AbortSignal;
  readonly createLogStream?: CreateLogStream;
};

export type BackgroundShellTask = Task<
  BackgroundShellInput,
  BackgroundShellCheckpoint,
  ShellResult,
  object
>;

function clampPositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

type ShellCancelReasonDocValue = { reason: TaskCancelReason | null };

const ShellCancelReasonDoc = defineDoc<ShellCancelReasonDocValue>({
  kind: "eevee.shell-cancel-reason",
  version: 1,
  scope: "task",
  initial: () => ({ reason: null }),
  checkpointWhen: () => false,
});

export async function abortBackgroundTask(
  harness: Pick<Harness, "commit" | "abortTask">,
  taskId: TaskId,
  reason: TaskCancelReason,
  context: Context,
): Promise<void> {
  await harness.commit(async (tx) => {
    const task = await tx.task(taskId);
    if (!task || task.state.status === "terminal") return;
    const doc = await tx.doc(ShellCancelReasonDoc, taskId);
    doc.reason ??= reason;
  }, context);
  await harness.abortTask(taskId, context);
}

export async function abortActiveShellTasks(
  harness: Harness,
  reason: TaskCancelReason,
  context: Context,
): Promise<number> {
  const { tasks } = await harness.inspect(context);
  const active = tasks
    .map((entry) => entry.record)
    .filter(
      (task) =>
        isOwnedShellTask(task, task.conversationId, task.id) &&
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
  if (record.status === "interrupted" && record.cancelReason !== undefined) {
    lines.push(
      `Stop requested before restart (${record.cancelReason}); process exit is unconfirmed.`,
    );
  }
  if (tail !== "") {
    lines.push("", "Output (tail):", tail);
  }
  return lines.join("\n");
}

type ShellRuntime = TaskRuntime<
  BackgroundShellInput,
  BackgroundShellCheckpoint,
  ShellResult,
  object
>;
type ShellTask = RunningTask<BackgroundShellInput, BackgroundShellCheckpoint, ShellResult>;

async function publishCompletion(
  tx: Tx,
  conversation: ConversationHandle,
  current: ShellTask,
  result: ShellResult,
  tail: string,
  notify: TaskCompletionNotifier | undefined,
  resolveLog: TaskLogPath | undefined,
): Promise<void> {
  const record = backgroundTaskRecordFromTask(
    {
      ...current,
      memos: undefined,
      state: { status: "terminal", outcome: { status: "completed", result } },
    },
    resolveLog,
  );
  const data: TaskNotification = {
    taskId: record.id,
    command: current.input.command,
    status: result.status,
    ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
    ...(result.error === undefined ? {} : { error: result.error }),
    ...(result.cancelReason === undefined ? {} : { cancelReason: result.cancelReason }),
    ...(result.status === "interrupted" && record.logPath !== undefined
      ? { logPath: record.logPath }
      : {}),
    ...(result.logBytes === undefined ? {} : { logBytes: result.logBytes }),
  };
  const content = buildCompletionNotice(record, tail, result.logBytes);
  const requestId = `eevee.task.done:${record.id}`;
  if (notify) {
    await notify(tx, conversation, {
      conversationId: current.conversationId,
      content,
      data,
      requestId,
    });
    return;
  }
  await conversation.admit(tx, {
    type: "input",
    content,
    whenBusy: "steer",
    onAbort: "keep",
    requestId,
    entry: { kind: TASK_NOTIFICATION_ENTRY_KIND, data },
  });
}

async function callerActive(tx: Tx, task: ShellTask): Promise<boolean> {
  if (!task.input.caller || task.state.checkpoint.detached) return true;
  const caller = await tx.task(task.input.caller.toolTaskId);
  return !!caller && !caller.abortRequested && !caller.state.outcome;
}

async function detach(
  runtime: ShellRuntime,
  log: TaskLogWriter | undefined,
  context: Context,
): Promise<boolean> {
  await log?.open();
  let transferred = false;
  await runtime.commit(async (tx, current) => {
    if (!(await callerActive(tx, current))) return undefined;
    const checkpoint = current.state.checkpoint;
    if (!checkpoint.detached) {
      const counts = await tx.doc(ShellTaskCountsDoc, current.conversationId);
      trackActiveShellTask(counts, current.id);
    }
    transferred = true;
    return {
      status: "running",
      checkpoint: {
        ...checkpoint,
        detached: true,
        ...(checkpoint.phase === "run" && log?.ready ? { logReady: true } : {}),
      },
    };
  }, context);
  return transferred;
}

const cancelled: ShellResult = { status: "cancelled" };

export function createBackgroundShellTask(options: ShellTaskDeps = {}): BackgroundShellTask {
  const admission = new ShellAdmission({
    ...(options.maxActivePerConversation === undefined
      ? {}
      : { maxPerConversation: options.maxActivePerConversation }),
    ...(options.maxActiveTotal === undefined ? {} : { maxTotal: options.maxActiveTotal }),
  });
  const maxLogBytes = clampPositiveInt(options.maxLogBytes, DEFAULT_MAX_LOG_BYTES);
  const powerShell = typeof options.powerShell === "object" ? options.powerShell : undefined;

  const logPathOf = (runtime: ShellRuntime) =>
    options.logPath?.(runtime.conversationId, BackgroundTaskId.from(runtime.taskId));

  const finish = async (
    runtime: ShellRuntime,
    result: ShellResult,
    context: Context,
    abort = false,
  ): Promise<void> => {
    if (runtime.signal.aborted) return;
    const [conversation, tail] = await Promise.all([
      runtime.conversation(runtime.conversationId, context),
      result.status === "interrupted" || !result.logReady ? "" : readLogTail(logPathOf(runtime)),
    ]);
    await runtime.commit(async (tx, current) => {
      const counted = current.state.checkpoint.detached;
      const detached = !current.input.caller || counted;
      const final = { ...result, detached };
      if (result.status === "cancelled" || result.status === "interrupted") {
        const { reason } = await tx.doc(ShellCancelReasonDoc, current.id);
        if (reason) final.cancelReason = reason;
        else if (result.status === "cancelled")
          final.cancelReason = options.closing?.aborted ? "shutdown" : "abort";
      }
      if (detached) {
        const counts = await tx.doc(ShellTaskCountsDoc, current.conversationId);
        if (counted) settleActiveShellTask(counts, current.id, result.status);
        if (
          conversation &&
          (!final.cancelReason ||
            final.cancelReason === "user" ||
            final.cancelReason === "shutdown")
        ) {
          await publishCompletion(
            tx,
            conversation,
            current,
            final,
            tail,
            options.notifyCompletion,
            options.logPath,
          );
        }
      }
      return {
        status: "terminal",
        outcome: abort
          ? { status: "aborted", reason: final.cancelReason ?? "abort", result: final }
          : { status: "completed", result: final },
      };
    }, context);
  };

  const execute = async (
    task: ShellTask,
    runtime: ShellRuntime,
    log: TaskLogWriter | undefined,
    onOutput: (text: string) => void,
    signal: AbortSignal,
    context: Context,
  ): Promise<ShellResult> => {
    const release = await admission.acquire(task.id, task.conversationId, signal);
    if (!release) return cancelled;
    try {
      if (signal.aborted) return cancelled;
      const env = await runtime.env(context);
      if (signal.aborted) return cancelled;
      if (!env) return { status: "failed", error: "No execution environment is configured" };
      if (!task.input.caller || task.state.checkpoint.detached) await log?.open();
      if (signal.aborted) return cancelled;
      let authorized = false;
      await runtime.commit(async (tx, current) => {
        const stop = await tx.doc(ShellCancelReasonDoc, current.id);
        if (stop.reason || !(await callerActive(tx, current)) || signal.aborted) return undefined;
        authorized = true;
        const { detached } = current.state.checkpoint;
        return {
          status: "running",
          checkpoint: {
            phase: "run",
            detached,
            ...(detached && log?.ready ? { logReady: true } : {}),
          },
        };
      }, context);
      if (!authorized || signal.aborted) return cancelled;
      return await runShell(
        env,
        task.input,
        options.shellEnvironment,
        powerShell?.programs,
        onOutput,
        context,
      );
    } finally {
      release();
    }
  };

  return defineTask<BackgroundShellInput, BackgroundShellCheckpoint, ShellResult>({
    name: BACKGROUND_SHELL_TASK_NAME,
    version: 1,
    initial: (input) => ({ phase: "queued", detached: input.caller?.mode === "async" }),
    phases: {
      queued: async (task, runtime, context) => {
        const { input } = task;
        let waiter: ShellWaiter | undefined;
        if (!task.state.checkpoint.detached) {
          if (input.caller && input.caller.mode !== "async") {
            waiter = ShellWaiter.find(input.caller, options.getHarness?.());
            if (!waiter) return finish(runtime, cancelled, context);
          } else if (!options.closing?.aborted) {
            await detach(runtime, undefined, context);
          }
        }

        const logPath = logPathOf(runtime);
        const log =
          logPath === undefined
            ? undefined
            : new TaskLogWriter(logPath, maxLogBytes, options.createLogStream);
        const limits = input.shell === "powershell" ? powerShell : options.bash;
        const retain = {
          maxBytes: limits?.maxBytes ?? DEFAULT_MAX_BYTES,
          maxLines: limits?.maxLines ?? DEFAULT_MAX_LINES,
        };
        let lastOutputAt: number | undefined;
        const onOutput = (text: string) => {
          if (!text) return;
          lastOutputAt = runtime.now();
          log?.write(text, retain);
          waiter?.output(text);
        };

        const stop = new AbortController();
        const signal = options.closing
          ? AbortSignal.any([runtime.signal, stop.signal, options.closing])
          : AbortSignal.any([runtime.signal, stop.signal]);
        const work = execute(
          task,
          runtime,
          log,
          onOutput,
          signal,
          withAbortSignal(signal, context),
        ).catch((error: unknown): ShellResult => {
          if (signal.aborted) return cancelled;
          return { status: "failed", error: errorMessage(error) };
        });
        const disarm =
          waiter && input.handoffAt !== undefined
            ? runtime.setTimer(
                () => {
                  void waiter?.requestHandoff();
                },
                Math.max(0, input.handoffAt - runtime.now()),
              )
            : undefined;
        let result: ShellResult;
        try {
          if (waiter) {
            const first = await Promise.race([work, waiter.requested]);
            if (first === "handoff" && !signal.aborted) {
              if (await detach(runtime, log, context)) {
                waiter.completeHandoff();
                waiter = undefined;
              } else stop.abort();
            } else if (first === "cancel" || first === "handoff") stop.abort();
          }
          result = await work;
        } catch (error) {
          stop.abort();
          await work;
          throw error;
        } finally {
          disarm?.();
          await log?.close();
        }
        const status = log?.status();
        await finish(
          runtime,
          {
            ...result,
            ...(log?.ready ? { logReady: true } : {}),
            ...(status?.logTruncated ? { logTruncated: true } : {}),
            ...(status?.logError === undefined ? {} : { logError: status.logError }),
            ...(lastOutputAt === undefined ? {} : { lastOutputAt }),
          },
          context,
        );
      },
      run: async (task, runtime, context) => {
        const { logReady } = task.state.checkpoint;
        const logBytes = logReady ? await fileSize(logPathOf(runtime)) : undefined;
        await finish(
          runtime,
          {
            status: "interrupted",
            error: LOST_TASK_HANDLE_DETAIL,
            ...(logReady ? { logReady } : {}),
            ...(logBytes === undefined ? {} : { logBytes }),
          },
          context,
        );
      },
    },
    abort: async (task, runtime, context) => {
      const { checkpoint } = task.state;
      const logReady = checkpoint.phase === "run" && checkpoint.logReady;
      await finish(
        runtime,
        {
          ...cancelled,
          ...(logReady ? { logReady } : {}),
        },
        context,
        true,
      );
    },
  });
}
