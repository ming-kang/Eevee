import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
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
import type { BackgroundTaskRecord } from "./docs.ts";
import {
  needsDiskFallback,
  type OutputReadOptions,
  type OutputSlice,
  readOutputFileSlice,
  sliceRetainedOutput,
  validateOutputReadOptions,
} from "./output.ts";
import { openTaskStream, type TaskManagerStreamOptions, type TaskStream } from "./stream.ts";

const MEMORY_LOG_BYTES = 256 * 1024;

export const DEFAULT_MAX_LOG_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_ACTIVE_PER_CONVERSATION = 4;
export const DEFAULT_MAX_ACTIVE_TOTAL = 8;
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
};

type TaskKey = string;

type MutableLogState = {
  logTruncated: boolean;
  logError?: string;
  overflowFailed: boolean;
  writtenBytes: number;
  stopped: boolean;
};

type LogSink = {
  readonly stream: WriteStream;
  readonly detach: () => void;
  readonly state: MutableLogState;
};

type TaskEntry = {
  readonly conversationId: ConversationId;
  readonly taskId: string;
  running?: RunningCommand;
  sink?: LogSink;
  logState?: MutableLogState;
  memoryLog?: CommandOutputBytes;
};

function clampPositiveInt(value: number | undefined, fallback: number, minimum = 1): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.floor(value));
}

export class TaskManager {
  readonly #logPath: TaskManagerOptions["logPath"];
  readonly maxLogBytes: number;
  readonly logOverflowPolicy: LogOverflowPolicy;
  readonly maxActivePerConversation: number;
  readonly maxActiveTotal: number;
  readonly maxFinishedPerConversation: number;
  readonly #entries = new Map<TaskKey, TaskEntry>();

  constructor(options: TaskManagerOptions = {}) {
    this.#logPath = options.logPath;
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

  #getOrCreateEntry(conversationId: ConversationId, taskId: string): TaskEntry {
    const key = this.#key(conversationId, taskId);
    let entry = this.#entries.get(key);
    if (entry === undefined) {
      entry = { conversationId, taskId };
      this.#entries.set(key, entry);
    }
    return entry;
  }

  #pruneEntry(key: TaskKey): void {
    const entry = this.#entries.get(key);
    if (
      entry !== undefined &&
      entry.running === undefined &&
      entry.sink === undefined &&
      entry.logState === undefined &&
      entry.memoryLog === undefined
    ) {
      this.#entries.delete(key);
    }
  }

  logPathOf(conversationId: ConversationId, taskId: string): string | undefined {
    return this.#logPath?.(conversationId, taskId);
  }

  attach(conversationId: ConversationId, taskId: string, running: RunningCommand): void {
    const entry = this.#getOrCreateEntry(conversationId, taskId);
    entry.running = running;
  }

  get(conversationId: ConversationId, taskId: string): RunningCommand | undefined {
    return this.#entries.get(this.#key(conversationId, taskId))?.running;
  }

  activeCount(conversationId?: ConversationId): number {
    let count = 0;
    for (const entry of this.#entries.values()) {
      if (entry.running === undefined || entry.running.settled) continue;
      if (conversationId === undefined || entry.conversationId === conversationId) {
        count += 1;
      }
    }
    return count;
  }

  listActive(conversationId?: ConversationId): ActiveTaskEntry[] {
    const active: ActiveTaskEntry[] = [];
    for (const entry of this.#entries.values()) {
      if (entry.running === undefined || entry.running.settled) continue;
      if (conversationId === undefined || entry.conversationId === conversationId) {
        active.push({
          conversationId: entry.conversationId,
          taskId: entry.taskId,
          command: entry.running,
        });
      }
    }
    return active;
  }

  delete(conversationId: ConversationId, taskId: string, retain = true): void {
    const key = this.#key(conversationId, taskId);
    const entry = this.#entries.get(key);
    if (entry === undefined || entry.running === undefined) return;
    const running = entry.running;
    entry.running = undefined;
    if (!retain) {
      entry.logState = undefined;
      this.#pruneEntry(key);
      return;
    }
    const output = running.outputBytes();
    if (output.totalBytes === 0) {
      this.#pruneEntry(key);
      return;
    }
    if (output.bytes.length <= MEMORY_LOG_BYTES) {
      entry.memoryLog = {
        bytes: Buffer.from(output.bytes),
        totalBytes: output.totalBytes,
        droppedBytes: output.droppedBytes,
      };
      return;
    }
    const start = alignUtf8Start(output.bytes, output.bytes.length - MEMORY_LOG_BYTES);
    entry.memoryLog = {
      bytes: Buffer.from(output.bytes.subarray(start)),
      totalBytes: output.totalBytes,
      droppedBytes: output.droppedBytes + start,
    };
  }

  kill(conversationId: ConversationId, taskId: string, reason: TaskKillReason = "tool"): boolean {
    const running = this.#entries.get(this.#key(conversationId, taskId))?.running;
    if (running === undefined) return false;
    running.kill(reason);
    return true;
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
    const state = this.#entries.get(this.#key(conversationId, taskId))?.logState;
    if (state === undefined) return { logTruncated: false };
    return {
      logTruncated: state.logTruncated,
      ...(state.logError === undefined ? {} : { logError: state.logError }),
      ...(state.overflowFailed ? { overflowFailed: true } : {}),
    };
  }

  async openLog(conversationId: ConversationId, taskId: string, running: RunningCommand) {
    const key = this.#key(conversationId, taskId);
    if (this.#entries.get(key)?.sink !== undefined) return;
    const path = this.#logPath?.(conversationId, taskId);
    if (path === undefined) return;

    const state: MutableLogState = {
      logTruncated: false,
      overflowFailed: false,
      writtenBytes: 0,
      stopped: false,
    };
    const entry = this.#getOrCreateEntry(conversationId, taskId);
    entry.logState = state;

    let stream: WriteStream;
    try {
      await mkdir(dirname(path), { recursive: true });
      stream = createWriteStream(path, { flags: "w" });
    } catch (error) {
      state.logError = errorMessage(error);
      state.stopped = true;
      return;
    }

    stream.on("error", (error) => {
      state.logError ??= errorMessage(error);
      state.stopped = true;
    });

    const writeBytes = (buf: Buffer) => {
      if (state.stopped || buf.length === 0) return;
      if (state.writtenBytes + buf.length <= this.maxLogBytes) {
        state.writtenBytes += buf.length;
        if (!stream.destroyed) stream.write(buf);
        return;
      }
      const remaining = Math.max(0, this.maxLogBytes - state.writtenBytes);
      if (remaining > 0) {
        const prefix = buf.subarray(0, alignUtf8End(buf, remaining));
        if (prefix.length > 0) {
          state.writtenBytes += prefix.length;
          if (!stream.destroyed) stream.write(prefix);
        }
      }
      state.stopped = true;
      if (this.logOverflowPolicy === "truncate") {
        state.logTruncated = true;
        if (!stream.destroyed) {
          stream.write(`\n[output truncated at ${formatSize(this.maxLogBytes)} limit]\n`);
        }
      } else {
        state.logError = "Output exceeded background log size limit";
        state.overflowFailed = true;
        running.kill("abort");
      }
    };

    const writeChunk = (chunk: string) => {
      if (state.stopped || chunk.length === 0) return;
      writeBytes(Buffer.from(chunk, "utf8"));
    };

    const snapshot = running.outputBytes();
    const detach = running.onOutput(writeChunk);
    entry.sink = { stream, detach, state };
    if (snapshot.droppedBytes > 0) {
      writeChunk(`[${snapshot.droppedBytes} bytes of earlier output were dropped]\n`);
    }
    writeBytes(snapshot.bytes);
  }

  async #closeSink(
    key: TaskKey,
    options?: { readonly footer?: string; readonly timeoutMs?: number },
  ): Promise<void> {
    const entry = this.#entries.get(key);
    const sink = entry?.sink;
    if (entry === undefined || sink === undefined) return;
    entry.sink = undefined;
    this.#pruneEntry(key);
    sink.detach();
    if (sink.stream.destroyed) return;
    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = () => {
        if (timer !== undefined) clearTimeout(timer);
        sink.stream.off("error", onError);
        sink.stream.off("finish", done);
        resolve();
      };
      const onError = (error: unknown) => {
        sink.state.logError ??= errorMessage(error);
        sink.state.stopped = true;
        done();
      };
      if (options?.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          sink.stream.destroy();
          done();
        }, options.timeoutMs);
        timer.unref?.();
      }
      sink.stream.once("error", onError);
      sink.stream.once("finish", done);
      if (options?.footer !== undefined && !sink.state.stopped) {
        sink.stream.write(options.footer);
      }
      sink.stream.end();
    });
  }

  async finishLog(conversationId: ConversationId, taskId: string, footer?: string): Promise<void> {
    await this.#closeSink(
      this.#key(conversationId, taskId),
      footer === undefined ? undefined : { footer },
    );
  }

  async cleanupLog(logPath: string): Promise<void> {
    await cleanupLog(logPath);
  }

  async evict(conversationId: ConversationId, taskId: string, logPath?: string): Promise<void> {
    const key = this.#key(conversationId, taskId);
    const entry = this.#entries.get(key);
    if (entry !== undefined) {
      entry.memoryLog = undefined;
      entry.logState = undefined;
      this.#pruneEntry(key);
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
    const running = entry?.running;
    if (running !== undefined) {
      const output = running.outputBytes();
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
    if (record.logPath !== undefined) {
      try {
        return await readOutputFileSlice(record.logPath, options);
      } catch {}
    }
    const log = entry?.memoryLog;
    if (log !== undefined) {
      return sliceRetainedOutput(log.bytes, log.droppedBytes, log.totalBytes, options);
    }
    return { text: "", totalBytes: 0, truncated: false, fromByte: 0, endByte: 0 };
  }

  killAll(): void {
    for (const entry of this.#entries.values()) {
      entry.running?.detachCancel();
      if (entry.sink !== undefined) {
        entry.sink.detach();
        entry.sink.stream.destroy();
      }
    }
    this.#entries.clear();
  }

  async close(graceMs = 3_000): Promise<void> {
    const running: RunningCommand[] = [];
    for (const entry of this.#entries.values()) {
      if (entry.running === undefined) continue;
      entry.running.detachCancel();
      running.push(entry.running);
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
    for (const [key, entry] of this.#entries) {
      entry.running = undefined;
      this.#pruneEntry(key);
    }

    const sinkKeys: TaskKey[] = [];
    for (const [key, entry] of this.#entries) {
      if (entry.sink !== undefined) sinkKeys.push(key);
    }
    await Promise.all(sinkKeys.map((key) => this.#closeSink(key, { timeoutMs: 500 })));
    this.#entries.clear();
  }
}

export function createTaskManager(options: TaskManagerOptions = {}): TaskManager {
  return new TaskManager(options);
}
