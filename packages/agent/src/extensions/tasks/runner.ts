import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { ConversationHandle, ConversationId, Tx } from "@earendil-works/pi-durable";
import type { BackgroundTaskId, TaskNotification } from "@eevee/protocol";
import { errorMessage } from "../../shared/guards.ts";
import { alignUtf8End, alignUtf8Start, formatSize } from "../../shared/truncate.ts";
import {
  type CommandOutcome,
  type CommandOutputBytes,
  type RunningCommand,
  type StartCommandOptions,
  startCommand,
  type TaskKillReason,
  type TaskShell,
} from "./command.ts";
import type { BackgroundTaskRecord, BackgroundTaskStatus } from "./docs.ts";
import {
  needsDiskFallback,
  type OutputReadOptions,
  type OutputSlice,
  readOutputFileSlice,
  sliceCapturedOutput,
  TaskLogUnavailableError,
  validateOutputReadOptions,
} from "./output.ts";
import { openTaskStream, type TaskManagerStreamOptions, type TaskStream } from "./stream.ts";

const MEMORY_LOG_BYTES = 256 * 1024;

const DEFAULT_MAX_LOG_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_ACTIVE_PER_CONVERSATION = 8;
const DEFAULT_MAX_ACTIVE_TOTAL = 32;
const DEFAULT_MAX_FINISHED_PER_CONVERSATION = 32;

export {
  type CommandOutcome,
  type RunningCommand,
  type StartCommandOptions,
  startCommand,
  type TaskKillReason,
  type TaskShell,
};

type LogOverflowPolicy = "truncate" | "fail";

async function cleanupLog(logPath: string): Promise<void> {
  await rm(logPath, { force: true }).catch(() => undefined);
}

export type TaskLogStatus = {
  readonly logTruncated: boolean;
  readonly logError?: string;
  readonly overflowFailed?: boolean;
};

type UnstartedOutcome =
  | { readonly kind: "cancelled"; readonly reason: TaskKillReason }
  | { readonly kind: "failed"; readonly error: string };

export type TaskAcquisition =
  | { readonly kind: "running"; readonly command: RunningCommand }
  | UnstartedOutcome
  | { readonly kind: "missing" }
  | { readonly kind: "signal" };

type ActiveTaskEntry = {
  readonly conversationId: ConversationId;
  readonly taskId: BackgroundTaskId;
  readonly command: RunningCommand;
};

type TaskManagerOptions = {
  readonly logPath?: (conversationId: ConversationId, taskId: BackgroundTaskId) => string;
  readonly maxLogBytes?: number;
  readonly logOverflowPolicy?: LogOverflowPolicy;
  readonly maxActivePerConversation?: number;
  readonly maxActiveTotal?: number;
  readonly maxFinishedPerConversation?: number;
  readonly describeConversation?: ConversationLabeler;
};

type TaskTransition =
  | {
      readonly kind: "started";
      readonly conversationId: ConversationId;
      readonly taskId: BackgroundTaskId;
      readonly command: string;
      readonly at: number;
    }
  | {
      readonly kind: "ended";
      readonly conversationId: ConversationId;
      readonly taskId: BackgroundTaskId;
      readonly status: BackgroundTaskStatus;
      readonly exitCode?: number;
      readonly durationMs: number;
      readonly at: number;
    };

export type TaskTransitionHook = (tx: Tx, transition: TaskTransition) => void | Promise<void>;

export type TaskCompletionNotice = {
  readonly conversationId: ConversationId;
  readonly content: string;
  readonly data: TaskNotification;
  readonly requestId: string;
};

export type TaskCompletionHook = (
  tx: Tx,
  conversation: ConversationHandle,
  notice: TaskCompletionNotice,
) => void | Promise<void>;

type ConversationLabeler = (
  conversationId: ConversationId,
) => string | undefined | Promise<string | undefined>;

type TaskKey = string;

class LogWriter {
  readonly #maxLogBytes: number;
  readonly #overflowPolicy: LogOverflowPolicy;
  #stream?: WriteStream;
  #detach?: () => void;
  #logTruncated = false;
  #logError?: string;
  #overflowFailed = false;
  #writtenBytes = 0;
  #stopped = false;
  #closed = false;

  constructor(maxLogBytes: number, overflowPolicy: LogOverflowPolicy) {
    this.#maxLogBytes = maxLogBytes;
    this.#overflowPolicy = overflowPolicy;
  }

  status(): TaskLogStatus {
    return {
      logTruncated: this.#logTruncated,
      ...(this.#logError === undefined ? {} : { logError: this.#logError }),
      ...(this.#overflowFailed ? { overflowFailed: true } : {}),
    };
  }

  async start(path: string, running: RunningCommand): Promise<void> {
    let stream: WriteStream;
    try {
      await mkdir(dirname(path), { recursive: true });
      if (this.#closed) return;
      stream = createWriteStream(path, { flags: "w" });
    } catch (error) {
      this.#logError = errorMessage(error);
      this.#stopped = true;
      return;
    }

    if (this.#closed) {
      stream.destroy();
      return;
    }

    this.#stream = stream;
    stream.on("error", (error) => {
      this.#logError ??= errorMessage(error);
      this.#stopped = true;
    });

    const writeBytes = (buf: Buffer) => {
      if (this.#stopped || buf.length === 0) return;
      if (this.#writtenBytes + buf.length <= this.#maxLogBytes) {
        this.#writtenBytes += buf.length;
        if (!stream.destroyed) stream.write(buf);
        return;
      }
      const remaining = Math.max(0, this.#maxLogBytes - this.#writtenBytes);
      if (remaining > 0) {
        const prefix = buf.subarray(0, alignUtf8End(buf, remaining));
        if (prefix.length > 0) {
          this.#writtenBytes += prefix.length;
          if (!stream.destroyed) stream.write(prefix);
        }
      }
      this.#stopped = true;
      if (this.#overflowPolicy === "truncate") {
        this.#logTruncated = true;
        if (!stream.destroyed) {
          stream.write(`\n[output truncated at ${formatSize(this.#maxLogBytes)} limit]\n`);
        }
      } else {
        this.#logError = "Output exceeded background log size limit";
        this.#overflowFailed = true;
        running.kill("abort");
      }
    };

    const writeChunk = (chunk: string) => {
      if (this.#stopped || chunk.length === 0) return;
      writeBytes(Buffer.from(chunk, "utf8"));
    };

    const snapshot = running.outputBytes();
    this.#detach = running.onOutput(writeChunk);
    if (snapshot.droppedBytes > 0) {
      writeChunk(`[${snapshot.droppedBytes} bytes of earlier output were dropped]\n`);
    }
    writeBytes(snapshot.bytes);
  }

  async close(options?: {
    readonly footer?: string;
    readonly timeoutMs?: number;
  }): Promise<TaskLogStatus> {
    if (this.#closed) return this.status();
    this.#closed = true;
    this.#detach?.();
    this.#detach = undefined;
    const stream = this.#stream;
    this.#stream = undefined;
    if (stream === undefined || stream.destroyed) return this.status();

    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = () => {
        if (timer !== undefined) clearTimeout(timer);
        stream.off("error", onError);
        stream.off("finish", done);
        resolve();
      };
      const onError = (error: unknown) => {
        this.#logError ??= errorMessage(error);
        this.#stopped = true;
        done();
      };
      if (options?.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          stream.destroy();
          done();
        }, options.timeoutMs);
        timer.unref?.();
      }
      stream.once("error", onError);
      stream.once("finish", done);
      if (options?.footer !== undefined && !this.#stopped) {
        stream.write(options.footer);
      }
      stream.end();
    });
    return this.status();
  }

  destroy(): void {
    this.#closed = true;
    this.#detach?.();
    this.#detach = undefined;
    const stream = this.#stream;
    this.#stream = undefined;
    if (stream !== undefined && !stream.destroyed) {
      stream.destroy();
    }
  }
}

type QueuedPhase = {
  readonly phase: "queued";
  readonly launch: () => RunningCommand;
  readonly acquisition: Promise<TaskAcquisition>;
  readonly resolve: (result: TaskAcquisition) => void;
  readonly startListeners: Set<(running: RunningCommand) => void>;
};

type RunningPhase = {
  readonly phase: "running";
  readonly running: RunningCommand;
  logWriter?: LogWriter;
};

type RetainedPhase = {
  readonly phase: "retained";
  readonly lastOutputAt?: number;
  readonly memoryLog?: CommandOutputBytes;
  readonly logStatus?: TaskLogStatus;
};

type TaskPhase =
  | QueuedPhase
  | RunningPhase
  | RetainedPhase
  | { readonly phase: "unstarted"; readonly outcome: UnstartedOutcome };

type TaskEntry = {
  readonly conversationId: ConversationId;
  readonly taskId: BackgroundTaskId;
  state: TaskPhase;
};

function clampPositiveInt(value: number | undefined, fallback: number, minimum = 1): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.floor(value));
}

function hasNotableLogStatus(status: TaskLogStatus | undefined): boolean {
  return (
    status !== undefined &&
    (status.logTruncated || status.logError !== undefined || status.overflowFailed === true)
  );
}

function retainMemoryLog(output: CommandOutputBytes): CommandOutputBytes | undefined {
  if (output.totalBytes === 0) return undefined;
  if (output.bytes.length <= MEMORY_LOG_BYTES) {
    return {
      bytes: Buffer.from(output.bytes),
      totalBytes: output.totalBytes,
      droppedBytes: output.droppedBytes,
    };
  }
  const start = alignUtf8Start(output.bytes, output.bytes.length - MEMORY_LOG_BYTES);
  return {
    bytes: Buffer.from(output.bytes.subarray(start)),
    totalBytes: output.totalBytes,
    droppedBytes: output.droppedBytes + start,
  };
}

export class TaskManager {
  readonly #logPath: TaskManagerOptions["logPath"];
  readonly maxLogBytes: number;
  readonly logOverflowPolicy: LogOverflowPolicy;
  readonly maxActivePerConversation: number;
  readonly maxActiveTotal: number;
  readonly maxFinishedPerConversation: number;
  readonly #entries = new Map<TaskKey, TaskEntry>();
  readonly #queue: TaskEntry[] = [];
  readonly #pendingAdoptions = new Map<ConversationId, Set<Promise<void>>>();
  #describeConversation: ConversationLabeler | undefined;
  #transitionHook: TaskTransitionHook | undefined;
  #completionHook: TaskCompletionHook | undefined;

  constructor(options: TaskManagerOptions = {}) {
    this.#logPath = options.logPath;
    this.#describeConversation = options.describeConversation;
    this.maxLogBytes = clampPositiveInt(options.maxLogBytes, DEFAULT_MAX_LOG_BYTES);
    this.logOverflowPolicy = options.logOverflowPolicy ?? "truncate";
    this.maxActivePerConversation = clampPositiveInt(
      options.maxActivePerConversation,
      DEFAULT_MAX_ACTIVE_PER_CONVERSATION,
    );
    this.maxActiveTotal = clampPositiveInt(options.maxActiveTotal, DEFAULT_MAX_ACTIVE_TOTAL);
    this.maxFinishedPerConversation = clampPositiveInt(
      options.maxFinishedPerConversation,
      DEFAULT_MAX_FINISHED_PER_CONVERSATION,
      0,
    );
  }

  #key(conversationId: ConversationId, taskId: BackgroundTaskId): TaskKey {
    return `${conversationId}:${taskId}`;
  }

  #clearQueue(): void {
    for (const entry of this.#queue.splice(0)) {
      this.#entries.delete(this.#key(entry.conversationId, entry.taskId));
      if (entry.state.phase === "queued") entry.state.resolve({ kind: "signal" });
    }
  }

  async withAdoption<T>(conversationId: ConversationId, fn: () => Promise<T>): Promise<T> {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let gates = this.#pendingAdoptions.get(conversationId);
    if (gates === undefined) {
      gates = new Set();
      this.#pendingAdoptions.set(conversationId, gates);
    }
    gates.add(gate);
    try {
      return await fn();
    } finally {
      gates.delete(gate);
      if (gates.size === 0) this.#pendingAdoptions.delete(conversationId);
      release();
    }
  }

  async waitForPendingAdoptions(conversationId: ConversationId): Promise<void> {
    const gates = this.#pendingAdoptions.get(conversationId);
    if (gates === undefined || gates.size === 0) return;
    await Promise.all([...gates]);
  }

  logPathOf(conversationId: ConversationId, taskId: BackgroundTaskId): string | undefined {
    return this.#logPath?.(conversationId, taskId);
  }

  lastOutputAtOf(conversationId: ConversationId, taskId: BackgroundTaskId): number | undefined {
    const entry = this.#entries.get(this.#key(conversationId, taskId));
    if (entry === undefined) return undefined;
    if (entry.state.phase === "running") return entry.state.running.lastOutputAt;
    if (entry.state.phase === "retained") return entry.state.lastOutputAt;
    return undefined;
  }

  overlayLastOutputAt<T extends BackgroundTaskRecord>(
    conversationId: ConversationId,
    record: T,
  ): T {
    const live = this.lastOutputAtOf(conversationId, record.id);
    if (live === undefined) return record;
    if (record.lastOutputAt !== undefined && record.lastOutputAt >= live) return record;
    return { ...record, lastOutputAt: live };
  }

  hasCapacity(conversationId: ConversationId): boolean {
    return (
      this.activeCount(conversationId) < this.maxActivePerConversation &&
      this.activeCount() < this.maxActiveTotal
    );
  }

  attach(conversationId: ConversationId, taskId: BackgroundTaskId, running: RunningCommand): void {
    const key = this.#key(conversationId, taskId);
    this.#entries.set(key, {
      conversationId,
      taskId,
      state: { phase: "running", running },
    });
    void running.done.finally(() => {
      if (this.#queue.length > 0) this.pumpQueue();
    });
  }

  enqueueQueued(
    conversationId: ConversationId,
    taskId: BackgroundTaskId,
    launch: () => RunningCommand,
  ): Promise<TaskAcquisition> {
    const key = this.#key(conversationId, taskId);
    const { promise, resolve } = Promise.withResolvers<TaskAcquisition>();
    const entry: TaskEntry = {
      conversationId,
      taskId,
      state: { phase: "queued", launch, acquisition: promise, resolve, startListeners: new Set() },
    };
    this.#entries.set(key, entry);
    this.#queue.push(entry);
    this.pumpQueue();
    return promise;
  }

  async acquire(
    conversationId: ConversationId,
    taskId: BackgroundTaskId,
    request: { signal: AbortSignal } | { cancel: TaskKillReason },
  ): Promise<TaskAcquisition> {
    const key = this.#key(conversationId, taskId);
    if (!this.#entries.has(key)) await this.waitForPendingAdoptions(conversationId);
    const state = this.#entries.get(key)?.state;
    if ("cancel" in request) this.kill(conversationId, taskId, request.cancel);
    if (state?.phase === "running") return { kind: "running", command: state.running };
    if ("signal" in request && request.signal.aborted) {
      this.cancelQueued(conversationId, taskId);
      return { kind: "signal" };
    }
    if (state?.phase === "unstarted") return state.outcome;
    if (state?.phase !== "queued") return { kind: "missing" };
    if ("cancel" in request) return state.acquisition;

    const { signal } = request;
    const stop = () => this.cancelQueued(conversationId, taskId);
    signal.addEventListener("abort", stop, { once: true });
    try {
      return await state.acquisition;
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  cancelQueued(
    conversationId: ConversationId,
    taskId: BackgroundTaskId,
    reason?: TaskKillReason,
  ): boolean {
    const key = this.#key(conversationId, taskId);
    const entry = this.#entries.get(key);
    if (entry?.state.phase !== "queued") return false;
    const index = this.#queue.indexOf(entry);
    if (index < 0) return false;
    this.#queue.splice(index, 1);
    const { resolve } = entry.state;
    if (reason === undefined) {
      this.#entries.delete(key);
      resolve({ kind: "signal" });
    } else {
      const outcome = { kind: "cancelled", reason } as const;
      entry.state = { phase: "unstarted", outcome };
      resolve(outcome);
    }
    return true;
  }

  onTaskStarted(
    conversationId: ConversationId,
    taskId: BackgroundTaskId,
    listener: (running: RunningCommand) => void,
  ): () => void {
    const entry = this.#entries.get(this.#key(conversationId, taskId));
    if (entry?.state.phase !== "queued") return () => {};
    const listeners = entry.state.startListeners;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  pumpQueue(): void {
    if (this.#queue.length === 0) return;
    let index = 0;
    while (index < this.#queue.length) {
      if (this.activeCount() >= this.maxActiveTotal) break;
      const entry = this.#queue[index];
      if (entry === undefined) break;
      if (!this.hasCapacity(entry.conversationId)) {
        index += 1;
        continue;
      }
      this.#queue.splice(index, 1);
      const { state, conversationId, taskId } = entry;
      if (state.phase !== "queued") continue;
      let running: RunningCommand;
      try {
        running = state.launch();
      } catch (error) {
        const outcome = {
          kind: "failed",
          error: errorMessage(error) || "Failed to start queued task",
        } as const;
        entry.state = { phase: "unstarted", outcome };
        state.resolve(outcome);
        continue;
      }
      this.attach(conversationId, taskId, running);
      for (const listener of state.startListeners) {
        try {
          listener(running);
        } catch {}
      }
      state.resolve({ kind: "running", command: running });
    }
  }

  get(conversationId: ConversationId, taskId: BackgroundTaskId): RunningCommand | undefined {
    const entry = this.#entries.get(this.#key(conversationId, taskId));
    return entry?.state.phase === "running" ? entry.state.running : undefined;
  }

  setConversationLabeler(labeler: ConversationLabeler | undefined): void {
    this.#describeConversation = labeler;
  }

  setTransitionHook(hook: TaskTransitionHook | undefined): void {
    this.#transitionHook = hook;
  }

  setCompletionHook(hook: TaskCompletionHook | undefined): void {
    this.#completionHook = hook;
  }

  async notifyCompletion(
    tx: Tx,
    conversation: ConversationHandle,
    notice: TaskCompletionNotice,
  ): Promise<boolean> {
    if (this.#completionHook === undefined) return false;
    await this.#completionHook(tx, conversation, notice);
    return true;
  }

  async notifyStarted(
    tx: Tx,
    conversationId: ConversationId,
    record: Readonly<BackgroundTaskRecord>,
  ): Promise<void> {
    await this.#transitionHook?.(tx, {
      kind: "started",
      conversationId,
      taskId: record.id,
      command: record.command,
      at: record.startedAt,
    });
  }

  async notifyEnded(
    tx: Tx,
    conversationId: ConversationId,
    record: Readonly<BackgroundTaskRecord>,
  ): Promise<void> {
    const at = record.endedAt ?? record.startedAt;
    await this.#transitionHook?.(tx, {
      kind: "ended",
      conversationId,
      taskId: record.id,
      status: record.status,
      ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
      durationMs: Math.max(0, at - record.startedAt),
      at,
    });
  }

  async describeConversation(conversationId: ConversationId): Promise<string> {
    const label = await this.#describeConversation?.(conversationId);
    return label === undefined || label === "" ? `conv ${conversationId}` : label;
  }

  hasPendingWork(): boolean {
    return this.#queue.length > 0 || this.#pendingAdoptions.size > 0 || this.activeCount() > 0;
  }

  activeCount(conversationId?: ConversationId): number {
    let count = 0;
    for (const entry of this.#entries.values()) {
      if (entry.state.phase !== "running" || entry.state.running.settled) continue;
      if (conversationId === undefined || entry.conversationId === conversationId) {
        count += 1;
      }
    }
    return count;
  }

  listActive(conversationId?: ConversationId): ActiveTaskEntry[] {
    const active: ActiveTaskEntry[] = [];
    for (const entry of this.#entries.values()) {
      if (entry.state.phase !== "running" || entry.state.running.settled) continue;
      if (conversationId === undefined || entry.conversationId === conversationId) {
        active.push({
          conversationId: entry.conversationId,
          taskId: entry.taskId,
          command: entry.state.running,
        });
      }
    }
    return active;
  }

  listHeld(): Pick<ActiveTaskEntry, "conversationId" | "taskId">[] {
    return [...this.#entries.values()]
      .filter(({ state }) => state.phase === "queued" || state.phase === "running")
      .map(({ conversationId, taskId }) => ({ conversationId, taskId }));
  }

  delete(conversationId: ConversationId, taskId: BackgroundTaskId, retain = true): void {
    const key = this.#key(conversationId, taskId);
    const entry = this.#entries.get(key);
    if (entry === undefined) return;

    const { state } = entry;
    if (state.phase === "queued") {
      if (!retain) this.cancelQueued(conversationId, taskId);
      return;
    }
    if (state.phase !== "running") {
      if (!retain || state.phase === "unstarted") this.#entries.delete(key);
      return;
    }
    state.logWriter?.destroy();
    const { running } = state;
    const memoryLog = retain ? retainMemoryLog(running.outputBytes()) : undefined;
    const logStatus = state.logWriter?.status();
    if (
      retain &&
      (memoryLog !== undefined ||
        running.lastOutputAt !== undefined ||
        hasNotableLogStatus(logStatus))
    ) {
      entry.state = { phase: "retained", lastOutputAt: running.lastOutputAt, memoryLog, logStatus };
    } else {
      this.#entries.delete(key);
    }
    this.pumpQueue();
  }

  kill(
    conversationId: ConversationId,
    taskId: BackgroundTaskId,
    reason: TaskKillReason = "tool",
  ): boolean {
    const entry = this.#entries.get(this.#key(conversationId, taskId));
    if (entry === undefined) return false;
    if (entry.state.phase === "running") {
      if (!entry.state.running.settled) entry.state.running.kill(reason);
      return true;
    }
    return this.cancelQueued(conversationId, taskId, reason);
  }

  openStream(options: TaskManagerStreamOptions): Promise<TaskStream> {
    return openTaskStream(this, options);
  }

  logStatus(conversationId: ConversationId, taskId: BackgroundTaskId): TaskLogStatus {
    const state = this.#entries.get(this.#key(conversationId, taskId))?.state;
    if (state?.phase === "running" && state.logWriter) return state.logWriter.status();
    if (state?.phase === "retained" && state.logStatus) return state.logStatus;
    return { logTruncated: false };
  }

  async openLog(conversationId: ConversationId, taskId: BackgroundTaskId, running: RunningCommand) {
    const path = this.#logPath?.(conversationId, taskId);
    if (path === undefined) return;
    const key = this.#key(conversationId, taskId);
    const entry = this.#entries.get(key);
    if (entry === undefined || entry.state.phase !== "running") return;
    if (entry.state.logWriter !== undefined) return;
    const writer = new LogWriter(this.maxLogBytes, this.logOverflowPolicy);
    entry.state.logWriter = writer;
    await writer.start(path, running);
  }

  async finishLog(
    conversationId: ConversationId,
    taskId: BackgroundTaskId,
    footer?: string,
  ): Promise<void> {
    const state = this.#entries.get(this.#key(conversationId, taskId))?.state;
    if (state?.phase === "running") await state.logWriter?.close({ footer });
  }

  async cleanupLog(logPath: string): Promise<void> {
    await cleanupLog(logPath);
  }

  async evict(
    conversationId: ConversationId,
    taskId: BackgroundTaskId,
    logPath?: string,
  ): Promise<void> {
    const key = this.#key(conversationId, taskId);
    const entry = this.#entries.get(key);
    if (entry?.state.phase === "retained" || entry?.state.phase === "unstarted") {
      this.#entries.delete(key);
    }
    if (logPath !== undefined) {
      await cleanupLog(logPath);
    }
  }

  async readOutput(
    conversationId: ConversationId,
    taskId: BackgroundTaskId,
    record: BackgroundTaskRecord,
    options: OutputReadOptions = {},
  ): Promise<OutputSlice> {
    validateOutputReadOptions(options);
    const entry = this.#entries.get(this.#key(conversationId, taskId));
    if (entry?.state.phase === "running") {
      const output = entry.state.running.outputBytes();
      if (
        record.logPath !== undefined &&
        needsDiskFallback(output.droppedBytes, output.totalBytes, options)
      ) {
        try {
          return await readOutputFileSlice(record.logPath, options);
        } catch {}
      }
      return sliceCapturedOutput(output, options);
    }
    if (record.status === "queued") {
      return { text: "", totalBytes: 0, truncated: false, fromByte: 0, endByte: 0 };
    }
    const memoryLog = entry?.state.phase === "retained" ? entry.state.memoryLog : undefined;
    if (record.logPath !== undefined) {
      try {
        return await readOutputFileSlice(record.logPath, options);
      } catch (error) {
        if (memoryLog !== undefined) return sliceCapturedOutput(memoryLog, options);
        throw new TaskLogUnavailableError(taskId, record.logPath, { cause: error });
      }
    }
    return memoryLog === undefined
      ? { text: "", totalBytes: 0, truncated: false, fromByte: 0, endByte: 0 }
      : sliceCapturedOutput(memoryLog, options);
  }

  killAll(): void {
    this.#clearQueue();
    for (const entry of this.#entries.values()) {
      if (entry.state.phase === "running") {
        entry.state.running.detachCancel();
        entry.state.logWriter?.destroy();
      }
    }
    this.#entries.clear();
  }

  async close(graceMs = 3_000): Promise<void> {
    this.#clearQueue();
    const running: RunningCommand[] = [];
    const writers: LogWriter[] = [];
    for (const entry of this.#entries.values()) {
      if (entry.state.phase === "running") {
        entry.state.running.detachCancel();
        running.push(entry.state.running);
        if (entry.state.logWriter !== undefined) writers.push(entry.state.logWriter);
      }
    }
    if (running.length > 0) {
      const waitDone = Promise.allSettled(running.map((command) => command.done));
      const bounded = Math.max(0, graceMs);
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          waitDone,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, bounded);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    await Promise.all(writers.map((writer) => writer.close({ timeoutMs: 500 })));
    this.#entries.clear();
  }
}
