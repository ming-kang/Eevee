import { stat } from "node:fs/promises";
import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  defineTask,
  ROOT_CONVERSATION_ID,
  type Task,
  type TaskRuntime,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  BackgroundTaskId,
  TASK_NOTIFICATION_ENTRY_KIND,
  type TaskNotification,
} from "@eevee/protocol";
import {
  BACKGROUND_SHELL_TASK_NAME,
  type BackgroundTaskRecord,
  describeTaskOutcome,
  isTaskActiveStatus,
  isTaskTerminalStatus,
  LOST_TASK_HANDLE_DETAIL,
  TaskRecordDoc,
  TasksBoardDoc,
} from "./docs.ts";
import { utf8TailBytes } from "./output.ts";
import type {
  CommandOutcome,
  RunningCommand,
  TaskAcquisition,
  TaskKillReason,
  TaskLogStatus,
  TaskManager,
  TaskShell,
} from "./runner.ts";

type BackgroundShellInput = {
  readonly command: string;
  readonly shell?: TaskShell;
};

type EvictedTask = {
  readonly id: BackgroundTaskId;
  readonly logPath?: string;
};

type BackgroundShellCheckpoint =
  | { readonly phase: "run" }
  | { readonly phase: "evict"; readonly evicted: readonly EvictedTask[] };

const NOTIFICATION_TAIL_BYTES = 8192;
const LAST_OUTPUT_FLUSH_MS = 1_000;
const TERMINAL_COMPLETED = {
  status: "terminal",
  outcome: { status: "completed", result: null },
} as const;
const TERMINAL_ABORTED = {
  status: "terminal",
  outcome: { status: "aborted" },
} as const;

type ShellInvocation = {
  readonly runtime: TaskRuntime<BackgroundShellInput, BackgroundShellCheckpoint, null, object>;
  readonly context: Context;
  readonly manager: TaskManager;
  readonly taskId: BackgroundTaskId;
  readonly aborting: boolean;
};

type TaskOutcome =
  | { readonly status: "completed" | "failed"; readonly exitCode: number }
  | { readonly status: "failed" | "timed_out" | "interrupted"; readonly error: string }
  | { readonly status: "cancelled"; readonly cancelReason: TaskKillReason };

type TaskCompletion = {
  readonly outcome: TaskOutcome;
  readonly unstarted?: boolean;
  readonly lastOutputAt?: number;
  readonly logStatus?: TaskLogStatus;
  readonly tail?: string;
  readonly logBytes?: number;
};

class LastOutputFlusher {
  readonly #running: RunningCommand;
  readonly #isAborted: () => boolean;
  readonly #commitTs: (ts: number) => Promise<void>;
  readonly #detach: () => void;
  #stopped = false;
  #lastFlushWall = 0;
  #lastCommittedTs = 0;
  #pendingTs: number | undefined;
  #timer: NodeJS.Timeout | undefined;
  #inFlight: Promise<void> | undefined;

  constructor(
    running: RunningCommand,
    isAborted: () => boolean,
    commitTs: (ts: number) => Promise<void>,
  ) {
    this.#running = running;
    this.#isAborted = isAborted;
    this.#commitTs = commitTs;
    this.#detach = running.onOutput((chunk) => {
      if (chunk.length === 0) return;
      const ts = running.lastOutputAt;
      if (ts !== undefined) this.#schedule(ts);
    });
    if (running.lastOutputAt !== undefined) {
      this.#schedule(running.lastOutputAt);
    }
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }

  #schedule(ts: number): void {
    if (this.#stopped || this.#running.settled || this.#isAborted()) return;
    if (ts <= this.#lastCommittedTs) return;
    if (this.#pendingTs === undefined || ts > this.#pendingTs) this.#pendingTs = ts;
    if (this.#inFlight !== undefined || this.#timer !== undefined) return;
    const elapsed =
      this.#lastFlushWall === 0 ? LAST_OUTPUT_FLUSH_MS : Date.now() - this.#lastFlushWall;
    const delay = Math.max(0, LAST_OUTPUT_FLUSH_MS - elapsed);
    if (delay === 0) {
      this.#flush();
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#flush();
    }, delay);
    this.#timer.unref?.();
  }

  #flush(): void {
    if (this.#stopped || this.#running.settled || this.#isAborted()) return;
    const ts = this.#pendingTs;
    if (ts === undefined || ts <= this.#lastCommittedTs) return;
    if (this.#inFlight !== undefined) {
      this.#schedule(ts);
      return;
    }
    this.#pendingTs = undefined;
    this.#lastFlushWall = Date.now();
    const committed = ts;
    this.#inFlight = this.#commitTs(committed)
      .then(() => {
        if (committed > this.#lastCommittedTs) this.#lastCommittedTs = committed;
      })
      .catch(() => undefined)
      .finally(() => {
        this.#inFlight = undefined;
        if (
          !this.#stopped &&
          this.#pendingTs !== undefined &&
          this.#pendingTs > this.#lastCommittedTs
        ) {
          this.#schedule(this.#pendingTs);
        }
      });
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#detach();
    this.#clearTimer();
    if (this.#inFlight !== undefined) {
      await this.#inFlight;
    }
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
  if (record.status === "interrupted" && record.pid !== undefined) {
    lines.push(`Last known PID: ${record.pid}`);
  }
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

function commandOutcome(
  command: RunningCommand,
  result: CommandOutcome,
  log: TaskLogStatus,
  aborting: boolean,
): TaskOutcome {
  if (log.overflowFailed) {
    return { status: "failed", error: log.logError ?? "Output exceeded background log size limit" };
  }
  if (command.killed || aborting) {
    return {
      status: "cancelled",
      cancelReason: command.killReason ?? (aborting ? "abort" : "tool"),
    };
  }
  if (result.kind === "exit") {
    return { status: result.exitCode === 0 ? "completed" : "failed", exitCode: result.exitCode };
  }
  return { status: result.code === "timeout" ? "timed_out" : "failed", error: result.message };
}

function logFooter(outcome: TaskOutcome): string {
  if (outcome.status === "cancelled") {
    return outcome.cancelReason === "user" ? "\n[cancelled by user]\n" : "\n[cancelled]\n";
  }
  return "exitCode" in outcome
    ? `\n[exited with code ${outcome.exitCode}]\n`
    : `\n[error: ${outcome.error}]\n`;
}

async function runEvictions(
  manager: TaskManager,
  conversationId: ConversationId,
  evicted: readonly EvictedTask[],
): Promise<void> {
  for (const item of evicted) {
    await manager.evict(conversationId, item.id, item.logPath);
  }
}

async function evictFinishedTasks(
  tx: Tx,
  conversationId: ConversationId,
  maxFinished: number,
): Promise<EvictedTask[]> {
  const board = await tx.doc(TasksBoardDoc, conversationId);
  const terminal: EvictedTask[] = [];
  for (const id of board.order) {
    const rec = await tx.doc(TaskRecordDoc, conversationId, id, null);
    if (isTaskTerminalStatus(rec.status)) {
      terminal.push({ id, ...(rec.logPath === undefined ? {} : { logPath: rec.logPath }) });
    }
  }
  const excess = terminal.length - maxFinished;
  if (excess <= 0) return [];
  const toEvict = terminal.slice(0, excess);
  const evictIds = new Set(toEvict.map((entry) => entry.id));
  const kept = board.order.filter((id) => !evictIds.has(id));
  board.order.splice(0, board.order.length, ...kept);
  return toEvict;
}

export async function endTaskInTx(
  tx: Tx,
  manager: TaskManager,
  conversationId: ConversationId,
  taskId: BackgroundTaskId,
  completion: TaskCompletion,
  endedAt: number,
): Promise<BackgroundTaskRecord | undefined> {
  const board = await tx.doc(TasksBoardDoc, conversationId);
  if (!board.order.includes(taskId)) return undefined;
  const doc = await tx.doc(TaskRecordDoc, conversationId, taskId, null);
  if (!isTaskActiveStatus(doc.status)) return undefined;

  const { outcome, lastOutputAt, logStatus } = completion;
  if (completion.unstarted || (doc.status === "queued" && outcome.status === "cancelled")) {
    delete doc.logPath;
  }
  Object.assign(doc, outcome);
  doc.endedAt = endedAt;
  if (lastOutputAt !== undefined) doc.lastOutputAt = Math.max(doc.lastOutputAt ?? 0, lastOutputAt);
  if (logStatus?.logTruncated) doc.logTruncated = true;
  if (logStatus?.logError !== undefined) doc.logError = logStatus.logError;
  await manager.notifyEnded(tx, conversationId, doc);
  return doc;
}

async function commitTerminalState(
  invocation: ShellInvocation,
  completion: TaskCompletion,
): Promise<void> {
  const { runtime, context, manager, taskId, aborting } = invocation;
  const { outcome, logBytes } = completion;
  const conversationId = runtime.conversationId;
  const terminal = aborting ? TERMINAL_ABORTED : TERMINAL_COMPLETED;
  const notify = !aborting && (outcome.status !== "cancelled" || outcome.cancelReason === "user");
  const conv = notify ? await runtime.conversation(conversationId, context) : undefined;
  let evicted: EvictedTask[] = [];
  await runtime.commit(async (tx) => {
    const doc = await endTaskInTx(tx, manager, conversationId, taskId, completion, runtime.now());
    if (doc !== undefined && conv !== undefined) {
      const interrupted = outcome.status === "interrupted";
      const data = {
        taskId,
        command: doc.command,
        ...outcome,
        ...(interrupted && doc.pid !== undefined ? { pid: doc.pid } : {}),
        ...(interrupted && doc.logPath !== undefined ? { logPath: doc.logPath } : {}),
        ...(logBytes === undefined ? {} : { logBytes }),
      } satisfies TaskNotification;
      const content = buildCompletionNotice(doc, completion.tail ?? "", logBytes);
      const delivered = await manager.notifyCompletion(tx, conv, {
        conversationId,
        content,
        data,
        requestId: `eevee.task.done:${taskId}`,
      });
      if (!delivered) {
        await conv.admit(tx, {
          type: "input",
          content,
          whenBusy: conversationId === ROOT_CONVERSATION_ID ? "followUp" : "steer",
          onAbort: "keep",
          requestId: `eevee.task.done:${taskId}`,
          entry: {
            kind: TASK_NOTIFICATION_ENTRY_KIND,
            data,
          },
        });
      }
    }
    evicted = await evictFinishedTasks(tx, conversationId, manager.maxFinishedPerConversation);
    if (evicted.length === 0) return terminal;
    return aborting ? undefined : { status: "running", checkpoint: { phase: "evict", evicted } };
  }, context);

  manager.delete(conversationId, taskId);
  if (aborting && evicted.length > 0) {
    await runEvictions(manager, conversationId, evicted);
    await runtime.commit(() => terminal, context);
  }
}

async function monitorCommand(
  invocation: ShellInvocation,
  command: RunningCommand,
): Promise<CommandOutcome> {
  const { runtime, context, manager, taskId } = invocation;
  const { conversationId, signal } = runtime;
  const detach = () => command.detachCancel();
  if (signal.aborted) detach();
  else signal.addEventListener("abort", detach, { once: true });
  let flusher: LastOutputFlusher | undefined;
  try {
    if (!signal.aborted) {
      const record = await runtime.snapshot(TaskRecordDoc, conversationId, taskId, context);
      if (record?.status === "queued") {
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(TaskRecordDoc, conversationId, taskId, null);
          if (doc.status === "queued") {
            doc.status = "running";
            doc.startedAt = runtime.now();
          }
        }, context);
      }
    }
    await manager.openLog(conversationId, taskId, command);
    flusher = new LastOutputFlusher(
      command,
      () => signal.aborted,
      (timestamp) =>
        runtime.commit(async (tx) => {
          const doc = await tx.doc(TaskRecordDoc, conversationId, taskId, null);
          if (isTaskActiveStatus(doc.status) && (doc.lastOutputAt ?? 0) < timestamp) {
            doc.lastOutputAt = timestamp;
          }
        }, context),
    );
    return await command.done;
  } finally {
    signal.removeEventListener("abort", detach);
    await flusher?.stop();
  }
}

async function finishCommand(
  invocation: ShellInvocation,
  command: RunningCommand,
): Promise<TaskCompletion | undefined> {
  const { runtime, manager, taskId, aborting } = invocation;
  const { conversationId } = runtime;
  const result = aborting ? await command.done : await monitorCommand(invocation, command);
  if (!aborting && runtime.signal.aborted) {
    await manager.finishLog(conversationId, taskId);
    manager.delete(conversationId, taskId);
    return undefined;
  }
  const outcome = commandOutcome(
    command,
    result,
    manager.logStatus(conversationId, taskId),
    aborting,
  );
  await manager.finishLog(conversationId, taskId, logFooter(outcome));
  return {
    outcome,
    lastOutputAt: command.lastOutputAt,
    logStatus: manager.logStatus(conversationId, taskId),
    tail: utf8TailBytes(command.outputBytes().bytes, NOTIFICATION_TAIL_BYTES).text,
  };
}

async function resolveTask(
  invocation: ShellInvocation,
  acquired: TaskAcquisition,
): Promise<TaskCompletion | undefined> {
  const { runtime, context, manager, taskId, aborting } = invocation;
  const { conversationId } = runtime;
  switch (acquired.kind) {
    case "signal":
      return undefined;
    case "running":
      return finishCommand(invocation, acquired.command);
    case "cancelled":
      return { outcome: { status: "cancelled", cancelReason: acquired.reason }, unstarted: true };
    case "failed":
      return { outcome: { status: "failed", error: acquired.error }, unstarted: true };
    case "missing": {
      if (aborting) {
        return {
          outcome: { status: "cancelled", cancelReason: "abort" },
          lastOutputAt: manager.lastOutputAtOf(conversationId, taskId),
          logStatus: manager.logStatus(conversationId, taskId),
        };
      }
      const record = await runtime.snapshot(TaskRecordDoc, conversationId, taskId, context);
      if (record === undefined || !isTaskActiveStatus(record.status)) {
        await runtime.commit(() => TERMINAL_COMPLETED, context);
        return undefined;
      }
      const log =
        record.logPath === undefined
          ? undefined
          : await stat(record.logPath).catch(() => undefined);
      return {
        outcome: { status: "interrupted", error: LOST_TASK_HANDLE_DETAIL },
        logBytes: log?.isFile() ? log.size : undefined,
      };
    }
  }
}

async function settleTask(invocation: ShellInvocation): Promise<void> {
  const { runtime, manager, taskId, aborting } = invocation;
  const acquired = await manager.acquire(
    runtime.conversationId,
    taskId,
    aborting ? { cancel: "abort" } : { signal: runtime.signal },
  );
  const completion = await resolveTask(invocation, acquired);
  if (completion === undefined || (!aborting && runtime.signal.aborted)) return;
  await commitTerminalState(invocation, completion);
}

export type BackgroundShellTask = Task<
  BackgroundShellInput,
  BackgroundShellCheckpoint,
  null,
  object
>;

export function createBackgroundShellTask(manager: TaskManager): BackgroundShellTask {
  return defineTask<BackgroundShellInput, BackgroundShellCheckpoint, null>({
    name: BACKGROUND_SHELL_TASK_NAME,
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: (_task, runtime, context) =>
        settleTask({
          runtime,
          context,
          manager,
          taskId: BackgroundTaskId.from(runtime.taskId),
          aborting: false,
        }),
      evict: async (task, runtime, context) => {
        await runEvictions(manager, runtime.conversationId, task.state.checkpoint.evicted);
        await runtime.commit(() => TERMINAL_COMPLETED, context);
      },
    },
    abort: async (task, runtime, context) => {
      if (task.state.checkpoint.phase === "evict") {
        await runEvictions(manager, runtime.conversationId, task.state.checkpoint.evicted);
        await runtime.commit(() => TERMINAL_ABORTED, context);
        return;
      }
      await settleTask({
        runtime,
        context,
        manager,
        taskId: BackgroundTaskId.from(runtime.taskId),
        aborting: true,
      });
    },
  });
}
