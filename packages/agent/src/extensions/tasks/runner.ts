import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { errorMessage } from "../../shared/guards.ts";
import { alignUtf8End, alignUtf8Start, formatSize } from "../../shared/truncate.ts";
import {
  type CommandOutcome,
  type CommandOutput,
  type CommandOutputBytes,
  RETAINED_OUTPUT_BYTES,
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
  sliceRetainedOutput,
  TaskLogUnavailableError,
  validateOutputReadOptions,
} from "./output.ts";
import { openTaskStream, type TaskManagerStreamOptions, type TaskStream } from "./stream.ts";

const MEMORY_LOG_BYTES = 256 * 1024;

export const DEFAULT_MAX_LOG_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_ACTIVE_PER_CONVERSATION = 8;
export const DEFAULT_MAX_ACTIVE_TOTAL = 32;
export const DEFAULT_MAX_FINISHED_PER_CONVERSATION = 32;

export {
  type CommandOutcome,
  type CommandOutput,
  type CommandOutputBytes,
  RETAINED_OUTPUT_BYTES,
  type RunningCommand,
  type StartCommandOptions,
  startCommand,
  type TaskKillReason,
  type TaskShell,
};
export type LogOverflowPolicy = "truncate" | "fail";

export async function cleanupLog(logPath: string): Promise<void> {
  await rm(logPath, { force: true }).catch(() => undefined);
}

export type TaskLogStatus = {
  readonly logTruncated: boolean;
  readonly logError?: string;
  readonly overflowFailed?: boolean;
};

export type ActiveTaskEntry = {
  readonly conversationId: ConversationId;
  readonly taskId: string;
  readonly command: RunningCommand;
};

export type TaskManagerOptions = {
  readonly logPath?: (conversationId: ConversationId, taskId: string) => string;
  readonly maxLogBytes?: number;
  readonly logOverflowPolicy?: LogOverflowPolicy;
  readonly maxActivePerConversation?: number;
  readonly maxActiveTotal?: number;
  readonly maxFinishedPerConversation?: number;
  readonly describeConversation?: ConversationLabeler;
};

export type TaskTransition =
  | {
      readonly kind: "started";
      readonly conversationId: ConversationId;
      readonly taskId: string;
      readonly command: string;
      readonly at: number;
    }
  | {
      readonly kind: "ended";
      readonly conversationId: ConversationId;
      readonly taskId: string;
      readonly status: BackgroundTaskStatus;
      readonly exitCode?: number;
      readonly durationMs: number;
      readonly at: number;
    };

export type TaskTransitionHook = (tx: Tx, transition: TaskTransition) => void | Promise<void>;

export type ConversationLabeler = (
  conversationId: ConversationId,
) => string | undefined | Promise<string | undefined>;

type TaskKey = string;

type QueuedTaskEntry = {
  readonly conversationId: ConversationId;
  readonly taskId: string;
  readonly launch: () => RunningCommand;
  readonly resolve: (running: RunningCommand | undefined) => void;
};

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
  queued?: QueuedTaskEntry;
  readonly promise: Promise<RunningCommand | undefined>;
  readonly startListeners: Set<(running: RunningCommand) => void>;
  cancelReason?: TaskKillReason;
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
  logWriter?: LogWriter;
  logStatus?: TaskLogStatus;
};

type TaskPhase = QueuedPhase | RunningPhase | RetainedPhase;

type TaskEntry = {
  readonly conversationId: ConversationId;
  readonly taskId: string;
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
  readonly #queue: QueuedTaskEntry[] = [];
  readonly #pendingAdoptions = new Map<ConversationId, Set<Promise<void>>>();
  #describeConversation: ConversationLabeler | undefined;
  #transitionHook: TaskTransitionHook | undefined;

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

  #key(conversationId: ConversationId, taskId: string): TaskKey {
    return `${conversationId}:${taskId}`;
  }

  #pruneRetained(key: TaskKey, state: RetainedPhase): void {
    if (
      state.memoryLog === undefined &&
      state.lastOutputAt === undefined &&
      state.logWriter === undefined &&
      !hasNotableLogStatus(state.logStatus)
    ) {
      this.#entries.delete(key);
    }
  }

  #clearQueue(): void {
    const queued = this.#queue.splice(0, this.#queue.length);
    for (const item of queued) {
      item.resolve(undefined);
    }
  }

  async withAdoption<T>(conversationId: ConversationId, fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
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

  logPathOf(conversationId: ConversationId, taskId: string): string | undefined {
    return this.#logPath?.(conversationId, taskId);
  }

  lastOutputAtOf(conversationId: ConversationId, taskId: string): number | undefined {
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

  attach(conversationId: ConversationId, taskId: string, running: RunningCommand): void {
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
    taskId: string,
    launch: () => RunningCommand,
  ): Promise<RunningCommand | undefined> {
    const key = this.#key(conversationId, taskId);
    let resolveQueued!: (running: RunningCommand | undefined) => void;
    const promise = new Promise<RunningCommand | undefined>((resolve) => {
      resolveQueued = resolve;
    });
    const queued: QueuedTaskEntry = {
      conversationId,
      taskId,
      launch,
      resolve: resolveQueued,
    };
    this.#entries.set(key, {
      conversationId,
      taskId,
      state: {
        phase: "queued",
        queued,
        promise,
        startListeners: new Set(),
      },
    });
    this.#queue.push(queued);
    this.pumpQueue();
    return promise;
  }

  waitForQueued(
    conversationId: ConversationId,
    taskId: string,
  ): Promise<RunningCommand | undefined> | undefined {
    const entry = this.#entries.get(this.#key(conversationId, taskId));
    return entry?.state.phase === "queued" ? entry.state.promise : undefined;
  }

  queuedCancelReason(conversationId: ConversationId, taskId: string): TaskKillReason | undefined {
    const entry = this.#entries.get(this.#key(conversationId, taskId));
    return entry?.state.phase === "queued" ? entry.state.cancelReason : undefined;
  }

  cancelQueued(conversationId: ConversationId, taskId: string, reason?: TaskKillReason): boolean {
    const key = this.#key(conversationId, taskId);
    const entry = this.#entries.get(key);
    if (entry === undefined || entry.state.phase !== "queued" || entry.state.queued === undefined) {
      return false;
    }
    const queued = entry.state.queued;
    const idx = this.#queue.indexOf(queued);
    if (idx >= 0) this.#queue.splice(idx, 1);
    entry.state.queued = undefined;
    entry.state.startListeners.clear();
    if (reason !== undefined) {
      entry.state.cancelReason = reason;
    } else {
      this.#entries.delete(key);
    }
    queued.resolve(undefined);
    return true;
  }

  onTaskStarted(
    conversationId: ConversationId,
    taskId: string,
    listener: (running: RunningCommand) => void,
  ): () => void {
    const entry = this.#entries.get(this.#key(conversationId, taskId));
    if (entry === undefined || entry.state.phase !== "queued" || entry.state.queued === undefined) {
      return () => {};
    }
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
      const queued = this.#queue[index];
      if (queued === undefined) break;
      if (!this.hasCapacity(queued.conversationId)) {
        index += 1;
        continue;
      }
      this.#queue.splice(index, 1);
      const key = this.#key(queued.conversationId, queued.taskId);
      const entry = this.#entries.get(key);
      const listeners = entry?.state.phase === "queued" ? [...entry.state.startListeners] : [];
      if (entry?.state.phase === "queued") {
        entry.state.queued = undefined;
        entry.state.startListeners.clear();
      }
      let running: RunningCommand;
      try {
        running = queued.launch();
      } catch {
        this.#entries.delete(key);
        queued.resolve(undefined);
        continue;
      }
      this.attach(queued.conversationId, queued.taskId, running);
      for (const listener of listeners) {
        try {
          listener(running);
        } catch {}
      }
      queued.resolve(running);
    }
  }

  get(conversationId: ConversationId, taskId: string): RunningCommand | undefined {
    const entry = this.#entries.get(this.#key(conversationId, taskId));
    return entry?.state.phase === "running" ? entry.state.running : undefined;
  }

  setConversationLabeler(labeler: ConversationLabeler | undefined): void {
    this.#describeConversation = labeler;
  }

  setTransitionHook(hook: TaskTransitionHook | undefined): void {
    this.#transitionHook = hook;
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

  delete(conversationId: ConversationId, taskId: string, retain = true): void {
    const key = this.#key(conversationId, taskId);
    const entry = this.#entries.get(key);
    if (entry === undefined) return;

    if (!retain) {
      const wasRunning = entry.state.phase === "running";
      if (entry.state.phase === "queued" && entry.state.queued !== undefined) {
        const idx = this.#queue.indexOf(entry.state.queued);
        if (idx >= 0) this.#queue.splice(idx, 1);
        entry.state.queued.resolve(undefined);
      } else if (entry.state.phase === "running" || entry.state.phase === "retained") {
        entry.state.logWriter?.destroy();
      }
      this.#entries.delete(key);
      if (wasRunning) this.pumpQueue();
      return;
    }

    if (entry.state.phase !== "running") return;
    const { running, logWriter } = entry.state;
    const memoryLog = retainMemoryLog(running.outputBytes());
    const logStatus = logWriter?.status();
    const retained: RetainedPhase = {
      phase: "retained",
      ...(running.lastOutputAt === undefined ? {} : { lastOutputAt: running.lastOutputAt }),
      ...(memoryLog === undefined ? {} : { memoryLog }),
      ...(logWriter === undefined ? {} : { logWriter }),
      ...(logStatus === undefined ? {} : { logStatus }),
    };
    entry.state = retained;
    this.#pruneRetained(key, retained);
    this.pumpQueue();
  }

  kill(conversationId: ConversationId, taskId: string, reason: TaskKillReason = "tool"): boolean {
    const entry = this.#entries.get(this.#key(conversationId, taskId));
    if (entry === undefined) return false;
    if (entry.state.phase === "running") {
      entry.state.running.kill(reason);
      return true;
    }
    if (entry.state.phase === "queued" && entry.state.queued !== undefined) {
      return this.cancelQueued(conversationId, taskId, reason);
    }
    return false;
  }

  subscribeOutput(
    conversationId: ConversationId,
    taskId: string,
    listener: (chunk: string) => void,
  ): (() => void) | undefined {
    const running = this.get(conversationId, taskId);
    return running?.onOutput(listener);
  }

  openStream(options: TaskManagerStreamOptions): Promise<TaskStream> {
    return openTaskStream(this, options);
  }

  logStatus(conversationId: ConversationId, taskId: string): TaskLogStatus {
    const entry = this.#entries.get(this.#key(conversationId, taskId));
    if (entry === undefined || entry.state.phase === "queued") return { logTruncated: false };
    if (entry.state.phase === "running") {
      return entry.state.logWriter?.status() ?? { logTruncated: false };
    }
    return entry.state.logWriter?.status() ?? entry.state.logStatus ?? { logTruncated: false };
  }

  async openLog(conversationId: ConversationId, taskId: string, running: RunningCommand) {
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

  async finishLog(conversationId: ConversationId, taskId: string, footer?: string): Promise<void> {
    const key = this.#key(conversationId, taskId);
    const entry = this.#entries.get(key);
    if (entry === undefined || entry.state.phase === "queued") return;
    const writer = entry.state.logWriter;
    if (writer === undefined) return;
    entry.state.logWriter = undefined;
    const status = await writer.close(footer === undefined ? undefined : { footer });
    if (entry.state.phase === "retained") {
      entry.state.logStatus = status;
      this.#pruneRetained(key, entry.state);
    }
  }

  async cleanupLog(logPath: string): Promise<void> {
    await cleanupLog(logPath);
  }

  async evict(conversationId: ConversationId, taskId: string, logPath?: string): Promise<void> {
    const key = this.#key(conversationId, taskId);
    const entry = this.#entries.get(key);
    if (
      entry !== undefined &&
      (entry.state.phase === "retained" ||
        (entry.state.phase === "queued" && entry.state.queued === undefined))
    ) {
      if (entry.state.phase === "retained") entry.state.logWriter?.destroy();
      this.#entries.delete(key);
    }
    if (logPath !== undefined) {
      await cleanupLog(logPath);
    }
  }

  async readOutput(
    conversationId: ConversationId,
    taskId: string,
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
      return sliceRetainedOutput(output.bytes, output.droppedBytes, output.totalBytes, options);
    }
    if (record.status === "queued") {
      return { text: "", totalBytes: 0, truncated: false, fromByte: 0, endByte: 0 };
    }
    const memoryLog = entry?.state.phase === "retained" ? entry.state.memoryLog : undefined;
    if (record.logPath !== undefined) {
      try {
        return await readOutputFileSlice(record.logPath, options);
      } catch (error) {
        if (memoryLog !== undefined) {
          return sliceRetainedOutput(
            memoryLog.bytes,
            memoryLog.droppedBytes,
            memoryLog.totalBytes,
            options,
          );
        }
        throw new TaskLogUnavailableError(taskId, record.logPath, { cause: error });
      }
    }
    if (memoryLog !== undefined) {
      return sliceRetainedOutput(
        memoryLog.bytes,
        memoryLog.droppedBytes,
        memoryLog.totalBytes,
        options,
      );
    }
    return { text: "", totalBytes: 0, truncated: false, fromByte: 0, endByte: 0 };
  }

  killAll(): void {
    this.#clearQueue();
    for (const entry of this.#entries.values()) {
      if (entry.state.phase === "running") {
        entry.state.running.detachCancel();
        entry.state.logWriter?.destroy();
      } else if (entry.state.phase === "retained") {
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
      } else if (entry.state.phase === "retained" && entry.state.logWriter !== undefined) {
        writers.push(entry.state.logWriter);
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

export function createTaskManager(options: TaskManagerOptions = {}): TaskManager {
  return new TaskManager(options);
}
