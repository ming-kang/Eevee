import type { ConversationId, Session } from "@earendil-works/pi-durable";
import type { BackgroundTaskId, TaskStreamChunkEvent } from "@eevee/protocol";
import { errorMessage } from "../../shared/guards.ts";
import {
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  backgroundTaskRecordFromTask,
  durableTaskIdOf,
  isOwnedShellTask,
  isTaskTerminalStatus,
  type TaskLogPath,
} from "./docs.ts";
import {
  type OutputReadOptions,
  type OutputSlice,
  readTaskOutput,
  TASK_READ_MAX_BYTES,
  validateOutputReadOptions,
} from "./output.ts";

const outputSubscribers = new Map<string, Set<() => void>>();

export function subscribeTaskOutput(logPath: string, listener: () => void): () => void {
  let listeners = outputSubscribers.get(logPath);
  if (listeners === undefined) {
    listeners = new Set();
    outputSubscribers.set(logPath, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) outputSubscribers.delete(logPath);
  };
}

export function notifyTaskOutput(logPath: string): void {
  const listeners = outputSubscribers.get(logPath);
  if (listeners === undefined) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {}
  }
}

type TaskStreamCallbacks = {
  readonly onChunk: (chunk: TaskStreamChunkEvent) => void;
  readonly onStatus: (task: BackgroundTaskRecord) => void;
  readonly onEnd: (
    reason: "completed" | "terminal" | "failed" | "closed",
    message?: string,
  ) => void;
};

type TaskStreamSnapshot = {
  readonly task: BackgroundTaskRecord;
  readonly output: OutputSlice;
};

export type TaskStream = {
  readonly snapshot: TaskStreamSnapshot;
  readonly terminal: boolean;
  start(callbacks: TaskStreamCallbacks): void;
  close(): void;
};

export type TaskStreamOptions = {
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
    a.startedAt === b.startedAt
  );
}

export function observeConversationTask(
  commits: Pick<Session, "observeCommits">,
  conversationId: ConversationId,
  taskId: BackgroundTaskId,
  listener: (record: BackgroundTaskRecord) => void,
  resolveLog?: TaskLogPath,
): () => void {
  const durableId = durableTaskIdOf(taskId);
  const observation = commits.observeCommits({
    advance: (publication) => {
      for (const change of publication.changes) {
        if (
          change.type === "task" &&
          change.value.id === durableId &&
          isOwnedShellTask(change.value, conversationId, durableId)
        ) {
          listener(backgroundTaskRecordFromTask(change.value, resolveLog));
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

export async function openTaskStream(options: TaskStreamOptions): Promise<TaskStream> {
  if (options.options !== undefined) validateOutputReadOptions(options.options);
  const readOutput =
    options.readOutput ??
    ((record: BackgroundTaskRecord, opts?: OutputReadOptions) => readTaskOutput(record, opts));
  const fresh = (await options.readTask()) ?? options.record;
  const initialOutput = await readOutput(fresh, options.options);
  if (isTaskTerminalStatus(fresh.status)) {
    return terminalStream({ task: fresh, output: initialOutput });
  }

  let closed = false;
  let started = false;
  let callbacks: TaskStreamCallbacks | undefined;
  let lastTask = fresh;
  let nextByte = initialOutput.endByte;
  let scheduled = false;
  let pendingUpdates: Promise<void> = Promise.resolve();
  let unsubTask: (() => void) | undefined;
  let unsubOutput: (() => void) | undefined;

  const close = () => {
    if (closed) return;
    closed = true;
    unsubOutput?.();
    unsubOutput = undefined;
    unsubTask?.();
    unsubTask = undefined;
  };

  const failStream = (error: unknown) => {
    if (closed) return;
    const onEnd = callbacks?.onEnd;
    const message = errorMessage(error);
    close();
    onEnd?.("failed", message || "Task stream failed");
  };

  const drain = async (target: BackgroundTaskRecord): Promise<void> => {
    while (!closed) {
      const previous = nextByte;
      const slice = await readOutput(target, {
        mode: "head",
        sinceBytes: previous,
        bytes: TASK_READ_MAX_BYTES,
      });
      if (closed) return;
      if (slice.endByte <= previous) return;
      nextByte = slice.endByte;
      if (slice.text !== "") {
        callbacks?.onChunk({
          text: slice.text,
          fromByte: slice.fromByte,
          endByte: slice.endByte,
          totalBytes: slice.totalBytes,
        });
      }
      if (slice.endByte >= slice.totalBytes) return;
    }
  };

  const scheduleDrain = () => {
    if (closed || !started || scheduled) return;
    scheduled = true;
    pendingUpdates = pendingUpdates
      .then(async () => {
        scheduled = false;
        if (closed || !started) return;
        await drain(lastTask);
      })
      .catch(failStream);
  };

  const followOutput = (record: BackgroundTaskRecord) => {
    unsubOutput?.();
    unsubOutput = record.logPath ? subscribeTaskOutput(record.logPath, scheduleDrain) : undefined;
  };

  const handleTaskUpdate = async (incoming?: BackgroundTaskRecord): Promise<void> => {
    if (closed) return;
    const candidate = incoming ?? (await options.readTask());
    if (candidate === undefined || closed) return;
    if (taskStatusPhase(candidate.status) < taskStatusPhase(lastTask.status)) return;
    if (isTaskTerminalStatus(candidate.status)) {
      unsubOutput?.();
      unsubOutput = undefined;
      unsubTask?.();
      unsubTask = undefined;
      await drain(candidate);
      if (closed) return;
      lastTask = candidate;
      callbacks?.onStatus(candidate);
      const onEnd = callbacks?.onEnd;
      close();
      onEnd?.("completed");
      return;
    }
    if (!sameTaskRecord(candidate, lastTask)) {
      if (candidate.logPath !== lastTask.logPath) {
        followOutput(candidate);
        scheduleDrain();
      }
      lastTask = candidate;
      callbacks?.onStatus(candidate);
    }
  };

  const enqueueTaskUpdate = (next?: BackgroundTaskRecord) => {
    pendingUpdates = pendingUpdates.then(() => handleTaskUpdate(next)).catch(failStream);
  };

  return {
    snapshot: { task: fresh, output: initialOutput },
    terminal: false,
    start: (nextCallbacks) => {
      if (closed || started) return;
      started = true;
      callbacks = nextCallbacks;
      unsubTask = options.observeTask(enqueueTaskUpdate);
      followOutput(lastTask);
      pendingUpdates = pendingUpdates
        .then(async () => {
          if (closed) return;
          const [current] = await Promise.all([options.readTask(), drain(lastTask)]);
          if (current) await handleTaskUpdate(current);
        })
        .catch(failStream);
    },
    close,
  };
}
