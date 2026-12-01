import type { ConversationId, Session } from "@earendil-works/pi-durable";
import type { TaskStreamChunkEvent } from "@eevee/protocol";
import { errorMessage } from "../../shared/guards.ts";
import type { CommandOutputBytes } from "./command.ts";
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

export async function openTaskStream(
  manager: TaskManager,
  streamOptions: TaskManagerStreamOptions,
): Promise<TaskStream> {
  const { conversationId, record, options } = streamOptions;
  const taskId = record.id;
  if (options !== undefined) {
    validateOutputReadOptions(options);
  }

  const readSlice = (
    target: BackgroundTaskRecord,
    readOpts?: OutputReadOptions,
  ): Promise<OutputSlice> =>
    streamOptions.readOutput !== undefined
      ? streamOptions.readOutput(target, readOpts)
      : manager.readOutput(conversationId, taskId, target, readOpts);

  const overlay = (target: BackgroundTaskRecord): BackgroundTaskRecord =>
    manager.overlayLastOutputAt(conversationId, target);

  if (isTaskTerminalStatus(record.status)) {
    return {
      snapshot: { task: overlay(record), output: await readSlice(record, options) },
      terminal: true,
      start: () => {},
      close: () => {},
    };
  }

  let closed = false;
  let started = false;
  let startRequested = false;
  let callbacks: TaskStreamCallbacks | undefined;
  const bufferedChunks: string[] = [];
  const bufferedTaskUpdates: (BackgroundTaskRecord | undefined)[] = [];
  let unsubOutput: (() => void) | undefined;
  let unsubStart: (() => void) | undefined;
  let unsubTask: (() => void) | undefined;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    unsubOutput?.();
    unsubOutput = undefined;
    unsubStart?.();
    unsubStart = undefined;
    unsubTask?.();
    unsubTask = undefined;
    bufferedChunks.length = 0;
    bufferedTaskUpdates.length = 0;
  };

  let enqueueTaskUpdate = (_next?: BackgroundTaskRecord) => {};
  let snapshot: TaskStreamSnapshot;
  let live: CommandOutputBytes | undefined;
  const currentLive = (): CommandOutputBytes | undefined => live;
  let cursorByte = 0;

  const emitChunkText = (text: string) => {
    if (closed) return;
    const byteLen = Buffer.byteLength(text, "utf8");
    if (byteLen === 0) return;
    const fromByte = cursorByte;
    const endByte = fromByte + byteLen;
    cursorByte = endByte;
    callbacks?.onChunk({ text, fromByte, endByte, totalBytes: endByte });
  };

  const emitChunkSlice = (slice: OutputSlice) => {
    if (closed) return;
    if (slice.fromByte < cursorByte || slice.endByte <= cursorByte || slice.text.length === 0) {
      return;
    }
    cursorByte = slice.endByte;
    callbacks?.onChunk({
      text: slice.text,
      fromByte: slice.fromByte,
      endByte: slice.endByte,
      totalBytes: slice.totalBytes,
    });
  };

  const resolveInitialSnapshot = async (): Promise<{
    readonly snapshot: TaskStreamSnapshot;
    readonly terminal: boolean;
  }> => {
    if (live === undefined) {
      const freshTask = overlay((await streamOptions.readTask()) ?? record);
      if (isTaskTerminalStatus(freshTask.status)) {
        return {
          snapshot: { task: freshTask, output: await readSlice(freshTask, options) },
          terminal: true,
        };
      }
      const startedLive = currentLive();
      if (startedLive !== undefined) {
        const output = needsDiskFallback(startedLive.droppedBytes, startedLive.totalBytes, options)
          ? await readSlice(freshTask, options)
          : sliceRetainedOutput(
              startedLive.bytes,
              startedLive.droppedBytes,
              startedLive.totalBytes,
              options,
            );
        return { snapshot: { task: freshTask, output }, terminal: false };
      }
      const output = await readSlice(freshTask, options);
      return {
        snapshot: { task: freshTask, output },
        terminal: false,
      };
    }
    const preOutput = needsDiskFallback(live.droppedBytes, live.totalBytes, options)
      ? await readSlice(record, options)
      : undefined;
    const freshTask = overlay((await streamOptions.readTask()) ?? record);
    if (isTaskTerminalStatus(freshTask.status)) {
      return {
        snapshot: { task: freshTask, output: await readSlice(freshTask, options) },
        terminal: true,
      };
    }
    const output =
      preOutput ?? sliceRetainedOutput(live.bytes, live.droppedBytes, live.totalBytes, options);
    return { snapshot: { task: freshTask, output }, terminal: false };
  };

  try {
    unsubTask = streamOptions.observeTask((nextRecord) => {
      if (closed) return;
      if (!started) {
        bufferedTaskUpdates.push(nextRecord);
        return;
      }
      enqueueTaskUpdate(nextRecord);
    });

    const attachRunningOutput = (target: NonNullable<ReturnType<TaskManager["get"]>>) => {
      if (closed || unsubOutput !== undefined) return;
      unsubOutput = target.onOutput((chunk) => {
        if (closed) return;
        if (!started) {
          bufferedChunks.push(chunk);
          return;
        }
        emitChunkText(chunk);
      });
    };

    const running = manager.get(conversationId, taskId);
    if (running !== undefined) {
      attachRunningOutput(running);
      live = running.outputBytes();
    } else {
      unsubStart = manager.onTaskStarted(conversationId, taskId, (startedRunning) => {
        unsubStart = undefined;
        if (closed || unsubOutput !== undefined) return;
        attachRunningOutput(startedRunning);
        const initialBytes = startedRunning.outputBytes();
        if (!started) {
          live = initialBytes;
          return;
        }
        while (!closed && cursorByte < initialBytes.totalBytes) {
          const slice = sliceRetainedOutput(
            initialBytes.bytes,
            initialBytes.droppedBytes,
            initialBytes.totalBytes,
            {
              mode: "head",
              sinceBytes: cursorByte,
              endByte: initialBytes.totalBytes,
              bytes: TASK_READ_MAX_BYTES,
            },
          );
          if (
            slice.fromByte < cursorByte ||
            slice.endByte <= cursorByte ||
            slice.text.length === 0
          ) {
            break;
          }
          emitChunkSlice(slice);
        }
      });
    }

    const initial = await resolveInitialSnapshot();
    if (initial.terminal) {
      cleanup();
      return {
        snapshot: initial.snapshot,
        terminal: true,
        start: () => {},
        close: () => {},
      };
    }
    snapshot = initial.snapshot;
  } catch (error) {
    cleanup();
    throw error;
  }

  cursorByte = snapshot.output.endByte;
  let lastTask = snapshot.task;
  let pendingUpdates = Promise.resolve();

  const failStream = (error: unknown) => {
    if (closed) return;
    const message = errorMessage(error);
    const onEnd = callbacks?.onEnd;
    cleanup();
    onEnd?.("failed", message || "Task stream failed");
  };

  const emitDiskCatchUp = async (target: BackgroundTaskRecord, endByte?: number): Promise<void> => {
    while (!closed && (endByte === undefined || cursorByte < endByte)) {
      const slice = await readSlice(target, {
        mode: "head",
        sinceBytes: cursorByte,
        ...(endByte === undefined ? {} : { endByte }),
        bytes: TASK_READ_MAX_BYTES,
      });
      if (closed) return;
      if (slice.fromByte >= cursorByte && slice.endByte > cursorByte && slice.text.length > 0) {
        emitChunkSlice(slice);
        if (slice.endByte < (endByte ?? slice.totalBytes)) continue;
      }
      break;
    }
  };

  const processTaskUpdate = async (incoming?: BackgroundTaskRecord): Promise<void> => {
    if (closed) return;
    const rawCandidate = incoming ?? (await streamOptions.readTask());
    if (rawCandidate === undefined || closed) return;
    const candidate = overlay(rawCandidate);
    if (taskStatusPhase(candidate.status) < taskStatusPhase(lastTask.status)) {
      return;
    }
    if (isTaskTerminalStatus(candidate.status)) {
      unsubOutput?.();
      unsubOutput = undefined;
      unsubStart?.();
      unsubStart = undefined;
      await emitDiskCatchUp(candidate);
      if (closed) return;
      lastTask = candidate;
      callbacks?.onStatus(candidate);
      const onEnd = callbacks?.onEnd;
      cleanup();
      onEnd?.("completed");
      return;
    }
    if (!sameTaskRecord(candidate, lastTask)) {
      lastTask = candidate;
      callbacks?.onStatus(candidate);
    }
  };

  enqueueTaskUpdate = (nextRecord?: BackgroundTaskRecord) => {
    pendingUpdates = pendingUpdates.then(() => processTaskUpdate(nextRecord)).catch(failStream);
  };

  const emitLiveBufferCatchUp = () => {
    if (closed || live === undefined) return;
    while (!closed && cursorByte < live.totalBytes) {
      const slice = sliceRetainedOutput(live.bytes, live.droppedBytes, live.totalBytes, {
        mode: "head",
        sinceBytes: cursorByte,
        endByte: live.totalBytes,
        bytes: TASK_READ_MAX_BYTES,
      });
      if (slice.fromByte < cursorByte || slice.endByte <= cursorByte || slice.text.length === 0) {
        break;
      }
      emitChunkSlice(slice);
    }
  };

  const finishStart = () => {
    if (closed) return;
    while (!closed && bufferedChunks.length > 0) {
      for (const chunk of bufferedChunks.splice(0, bufferedChunks.length)) {
        emitChunkText(chunk);
      }
    }
    if (closed) return;
    started = true;
    for (const update of bufferedTaskUpdates.splice(0, bufferedTaskUpdates.length)) {
      enqueueTaskUpdate(update);
    }
  };

  return {
    snapshot,
    terminal: false,
    start: (nextCallbacks) => {
      if (closed || startRequested) return;
      startRequested = true;
      callbacks = nextCallbacks;

      if (live !== undefined && cursorByte < live.droppedBytes) {
        const droppedBytes = live.droppedBytes;
        void emitDiskCatchUp(lastTask, droppedBytes)
          .then(() => {
            if (closed) return;
            cursorByte = Math.max(cursorByte, droppedBytes);
            emitLiveBufferCatchUp();
            finishStart();
          })
          .catch(failStream);
        return;
      }

      if (live !== undefined && cursorByte < live.totalBytes) {
        emitLiveBufferCatchUp();
      }
      finishStart();
    },
    close: cleanup,
  };
}
