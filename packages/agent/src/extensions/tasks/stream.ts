import type { ConversationId, Session } from "@earendil-works/pi-durable";
import type { TaskStreamChunkEvent } from "@eevee/protocol";
import { errorMessage } from "../../shared/guards.ts";
import type { CommandOutputBytes, RunningCommand } from "./command.ts";
import {
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  isTaskTerminalStatus,
  TaskRecordDoc,
} from "./docs.ts";
import {
  needsDiskFallback,
  type OutputReadOptions,
  type OutputSlice,
  sliceRetainedOutput,
  TASK_READ_MAX_BYTES,
  validateOutputReadOptions,
} from "./output.ts";
import type { TaskManager } from "./runner.ts";

export type TaskStreamCallbacks = {
  readonly onChunk: (chunk: TaskStreamChunkEvent) => void;
  readonly onStatus: (task: BackgroundTaskRecord) => void;
  readonly onEnd: (
    reason: "completed" | "terminal" | "failed" | "closed",
    message?: string,
  ) => void;
};

export type TaskStreamSnapshot = {
  readonly task: BackgroundTaskRecord;
  readonly output: OutputSlice;
};

export type TaskStream = {
  readonly snapshot: TaskStreamSnapshot;
  readonly terminal: boolean;
  start(callbacks: TaskStreamCallbacks): void;
  close(): void;
};

export type TaskManagerStreamOptions = {
  readonly conversationId: ConversationId;
  readonly record: BackgroundTaskRecord;
  readonly options?: OutputReadOptions;
  readonly readTask: () => Promise<BackgroundTaskRecord | undefined>;
  readonly observeTask: (listener: (record?: BackgroundTaskRecord) => void) => () => void;
  readonly readOutput?: (
    record: BackgroundTaskRecord,
    options?: OutputReadOptions,
  ) => Promise<OutputSlice>;
};

export function taskStatusPhase(status: BackgroundTaskStatus): number {
  switch (status) {
    case "queued":
      return 0;
    case "running":
      return 1;
    case "stopping":
      return 2;
    default:
      return 3;
  }
}

function sameTaskRecord(a: BackgroundTaskRecord, b: BackgroundTaskRecord): boolean {
  return (
    a.id === b.id &&
    a.status === b.status &&
    a.exitCode === b.exitCode &&
    a.error === b.error &&
    a.cancelReason === b.cancelReason &&
    a.endedAt === b.endedAt &&
    a.lastOutputAt === b.lastOutputAt &&
    a.logPath === b.logPath &&
    a.logTruncated === b.logTruncated &&
    a.logError === b.logError &&
    a.command === b.command &&
    a.cwd === b.cwd &&
    a.shell === b.shell &&
    a.durableTaskId === b.durableTaskId &&
    a.startedAt === b.startedAt
  );
}

export function observeConversationTask(
  commits: Pick<Session, "observeCommits">,
  conversationId: ConversationId,
  taskId: string,
  listener: (record: BackgroundTaskRecord) => void,
): () => void {
  const observation = commits.observeCommits({
    advance: (publication) => {
      for (const change of publication.changes) {
        if (
          change.type === "document" &&
          change.kind === "change" &&
          change.conversationId === conversationId &&
          change.record.kind === TaskRecordDoc.definition.kind &&
          change.record.key === taskId
        ) {
          listener({ ...(change.value as BackgroundTaskRecord) });
        }
      }
    },
    end: () => undefined,
  });
  return () => observation.detach();
}

function terminalStream(snapshot: TaskStreamSnapshot): TaskStream {
  return {
    snapshot,
    terminal: true,
    start: () => {},
    close: () => {},
  };
}

class TaskStreamController {
  readonly #manager: TaskManager;
  readonly #streamOptions: TaskManagerStreamOptions;
  readonly #conversationId: ConversationId;
  readonly #taskId: string;
  readonly #options?: OutputReadOptions;

  #closed = false;
  #started = false;
  #startRequested = false;
  #callbacks?: TaskStreamCallbacks;
  readonly #bufferedChunks: string[] = [];
  readonly #bufferedTaskUpdates: (BackgroundTaskRecord | undefined)[] = [];
  #unsubOutput?: () => void;
  #unsubStart?: () => void;
  #unsubTask?: () => void;
  #live?: CommandOutputBytes;
  #cursorByte = 0;
  #lastTask: BackgroundTaskRecord;
  #pendingUpdates: Promise<void> = Promise.resolve();

  constructor(manager: TaskManager, streamOptions: TaskManagerStreamOptions) {
    this.#manager = manager;
    this.#streamOptions = streamOptions;
    this.#conversationId = streamOptions.conversationId;
    this.#taskId = streamOptions.record.id;
    this.#options = streamOptions.options;
    this.#lastTask = streamOptions.record;
  }

  #readSlice(target: BackgroundTaskRecord, readOpts?: OutputReadOptions): Promise<OutputSlice> {
    return this.#streamOptions.readOutput !== undefined
      ? this.#streamOptions.readOutput(target, readOpts)
      : this.#manager.readOutput(this.#conversationId, this.#taskId, target, readOpts);
  }

  #overlay(target: BackgroundTaskRecord): BackgroundTaskRecord {
    return this.#manager.overlayLastOutputAt(this.#conversationId, target);
  }

  #emitChunkText(text: string): void {
    if (this.#closed) return;
    const byteLen = Buffer.byteLength(text, "utf8");
    if (byteLen === 0) return;
    const fromByte = this.#cursorByte;
    const endByte = fromByte + byteLen;
    this.#cursorByte = endByte;
    this.#callbacks?.onChunk({ text, fromByte, endByte, totalBytes: endByte });
  }

  #emitChunkSlice(slice: OutputSlice): void {
    if (this.#closed) return;
    if (
      slice.fromByte < this.#cursorByte ||
      slice.endByte <= this.#cursorByte ||
      slice.text.length === 0
    ) {
      return;
    }
    this.#cursorByte = slice.endByte;
    this.#callbacks?.onChunk({
      text: slice.text,
      fromByte: slice.fromByte,
      endByte: slice.endByte,
      totalBytes: slice.totalBytes,
    });
  }

  #drainRetained(source: CommandOutputBytes): void {
    while (!this.#closed && this.#cursorByte < source.totalBytes) {
      const slice = sliceRetainedOutput(source.bytes, source.droppedBytes, source.totalBytes, {
        mode: "head",
        sinceBytes: this.#cursorByte,
        endByte: source.totalBytes,
        bytes: TASK_READ_MAX_BYTES,
      });
      if (
        slice.fromByte < this.#cursorByte ||
        slice.endByte <= this.#cursorByte ||
        slice.text.length === 0
      ) {
        break;
      }
      this.#emitChunkSlice(slice);
    }
  }

  async #emitDiskCatchUp(target: BackgroundTaskRecord, endByte?: number): Promise<void> {
    while (!this.#closed && (endByte === undefined || this.#cursorByte < endByte)) {
      const slice = await this.#readSlice(target, {
        mode: "head",
        sinceBytes: this.#cursorByte,
        ...(endByte === undefined ? {} : { endByte }),
        bytes: TASK_READ_MAX_BYTES,
      });
      if (this.#closed) return;
      if (
        slice.fromByte >= this.#cursorByte &&
        slice.endByte > this.#cursorByte &&
        slice.text.length > 0
      ) {
        this.#emitChunkSlice(slice);
        if (slice.endByte < (endByte ?? slice.totalBytes)) continue;
      }
      break;
    }
  }

  #attachRunningOutput(target: RunningCommand): void {
    if (this.#closed || this.#unsubOutput !== undefined) return;
    this.#unsubOutput = target.onOutput((chunk) => {
      if (this.#closed) return;
      if (!this.#started) {
        this.#bufferedChunks.push(chunk);
        return;
      }
      this.#emitChunkText(chunk);
    });
  }

  async #resolveInitialSnapshot(): Promise<{
    readonly snapshot: TaskStreamSnapshot;
    readonly terminal: boolean;
  }> {
    const preLive = this.#live;
    const preOutput =
      preLive !== undefined &&
      needsDiskFallback(preLive.droppedBytes, preLive.totalBytes, this.#options)
        ? await this.#readSlice(this.#streamOptions.record, this.#options)
        : undefined;
    const freshTask = this.#overlay(
      (await this.#streamOptions.readTask()) ?? this.#streamOptions.record,
    );
    if (isTaskTerminalStatus(freshTask.status)) {
      return {
        snapshot: { task: freshTask, output: await this.#readSlice(freshTask, this.#options) },
        terminal: true,
      };
    }
    if (preOutput !== undefined) {
      return { snapshot: { task: freshTask, output: preOutput }, terminal: false };
    }
    const activeLive = this.#live;
    const output =
      activeLive !== undefined &&
      !needsDiskFallback(activeLive.droppedBytes, activeLive.totalBytes, this.#options)
        ? sliceRetainedOutput(
            activeLive.bytes,
            activeLive.droppedBytes,
            activeLive.totalBytes,
            this.#options,
          )
        : await this.#readSlice(freshTask, this.#options);
    return { snapshot: { task: freshTask, output }, terminal: false };
  }

  #failStream(error: unknown): void {
    if (this.#closed) return;
    const message = errorMessage(error);
    const onEnd = this.#callbacks?.onEnd;
    this.close();
    onEnd?.("failed", message || "Task stream failed");
  }

  async #processTaskUpdate(incoming?: BackgroundTaskRecord): Promise<void> {
    if (this.#closed) return;
    const rawCandidate = incoming ?? (await this.#streamOptions.readTask());
    if (rawCandidate === undefined || this.#closed) return;
    const candidate = this.#overlay(rawCandidate);
    if (taskStatusPhase(candidate.status) < taskStatusPhase(this.#lastTask.status)) {
      return;
    }
    if (isTaskTerminalStatus(candidate.status)) {
      this.#unsubOutput?.();
      this.#unsubOutput = undefined;
      this.#unsubStart?.();
      this.#unsubStart = undefined;
      await this.#emitDiskCatchUp(candidate);
      if (this.#closed) return;
      this.#lastTask = candidate;
      this.#callbacks?.onStatus(candidate);
      const onEnd = this.#callbacks?.onEnd;
      this.close();
      onEnd?.("completed");
      return;
    }
    if (!sameTaskRecord(candidate, this.#lastTask)) {
      this.#lastTask = candidate;
      this.#callbacks?.onStatus(candidate);
    }
  }

  #enqueueTaskUpdate(nextRecord?: BackgroundTaskRecord): void {
    this.#pendingUpdates = this.#pendingUpdates
      .then(() => this.#processTaskUpdate(nextRecord))
      .catch((error) => this.#failStream(error));
  }

  #finishStart(): void {
    if (this.#closed) return;
    while (!this.#closed && this.#bufferedChunks.length > 0) {
      for (const chunk of this.#bufferedChunks.splice(0, this.#bufferedChunks.length)) {
        this.#emitChunkText(chunk);
      }
    }
    if (this.#closed) return;
    this.#started = true;
    for (const update of this.#bufferedTaskUpdates.splice(0, this.#bufferedTaskUpdates.length)) {
      this.#enqueueTaskUpdate(update);
    }
  }

  async open(): Promise<TaskStream> {
    if (isTaskTerminalStatus(this.#streamOptions.record.status)) {
      return terminalStream({
        task: this.#overlay(this.#streamOptions.record),
        output: await this.#readSlice(this.#streamOptions.record, this.#options),
      });
    }

    await this.#manager.waitForPendingAdoptions(this.#conversationId);

    try {
      this.#unsubTask = this.#streamOptions.observeTask((nextRecord) => {
        if (this.#closed) return;
        if (!this.#started) {
          this.#bufferedTaskUpdates.push(nextRecord);
          return;
        }
        this.#enqueueTaskUpdate(nextRecord);
      });

      const running = this.#manager.get(this.#conversationId, this.#taskId);
      if (running !== undefined) {
        this.#attachRunningOutput(running);
        this.#live = running.outputBytes();
      } else {
        this.#unsubStart = this.#manager.onTaskStarted(
          this.#conversationId,
          this.#taskId,
          (startedRunning) => {
            this.#unsubStart = undefined;
            if (this.#closed || this.#unsubOutput !== undefined) return;
            this.#attachRunningOutput(startedRunning);
            const initialBytes = startedRunning.outputBytes();
            if (!this.#started) {
              this.#live = initialBytes;
              return;
            }
            this.#drainRetained(initialBytes);
          },
        );
      }

      const initial = await this.#resolveInitialSnapshot();
      if (initial.terminal) {
        this.close();
        return terminalStream(initial.snapshot);
      }

      this.#cursorByte = initial.snapshot.output.endByte;
      this.#lastTask = initial.snapshot.task;
      return {
        snapshot: initial.snapshot,
        terminal: false,
        start: (callbacks) => this.#start(callbacks),
        close: () => this.close(),
      };
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #start(nextCallbacks: TaskStreamCallbacks): void {
    if (this.#closed || this.#startRequested) return;
    this.#startRequested = true;
    this.#callbacks = nextCallbacks;

    if (this.#live !== undefined && this.#cursorByte < this.#live.droppedBytes) {
      const droppedBytes = this.#live.droppedBytes;
      const liveSnapshot = this.#live;
      void this.#emitDiskCatchUp(this.#lastTask, droppedBytes)
        .then(() => {
          if (this.#closed) return;
          this.#cursorByte = Math.max(this.#cursorByte, droppedBytes);
          this.#drainRetained(liveSnapshot);
          this.#finishStart();
        })
        .catch((error) => this.#failStream(error));
      return;
    }

    if (this.#live !== undefined && this.#cursorByte < this.#live.totalBytes) {
      this.#drainRetained(this.#live);
    }
    this.#finishStart();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubOutput?.();
    this.#unsubOutput = undefined;
    this.#unsubStart?.();
    this.#unsubStart = undefined;
    this.#unsubTask?.();
    this.#unsubTask = undefined;
    this.#bufferedChunks.length = 0;
    this.#bufferedTaskUpdates.length = 0;
  }
}

export async function openTaskStream(
  manager: TaskManager,
  streamOptions: TaskManagerStreamOptions,
): Promise<TaskStream> {
  if (streamOptions.options !== undefined) {
    validateOutputReadOptions(streamOptions.options);
  }
  return new TaskStreamController(manager, streamOptions).open();
}
