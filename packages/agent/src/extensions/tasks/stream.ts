import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationId, Session, TaskRecord } from "@earendil-works/pi-durable";
import type { BackgroundTaskId, TaskStreamChunkEvent } from "@eevee/protocol";
import { errorMessage } from "../../shared/guards.ts";
import {
  BACKGROUND_SHELL_TASK_NAME,
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  backgroundTaskRecordFromTask,
  durableTaskIdOf,
  isTaskTerminalStatus,
} from "./docs.ts";
import {
  type OutputReadOptions,
  type OutputSlice,
  readTaskOutput,
  TASK_READ_MAX_BYTES,
  validateOutputReadOptions,
} from "./output.ts";
import { subscribeTaskOutput } from "./shell-task.ts";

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
): () => void {
  const durableId = durableTaskIdOf(taskId);
  const observation = commits.observeCommits({
    advance: (publication) => {
      for (const change of publication.changes) {
        if (
          change.type === "task" &&
          change.value.id === durableId &&
          change.value.conversationId === conversationId &&
          change.value.kind === BACKGROUND_SHELL_TASK_NAME &&
          change.value.background
        ) {
          listener(
            backgroundTaskRecordFromTask(change.value as TaskRecord<JsonValue, JsonValue, unknown>),
          );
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

  const drain = async (target: BackgroundTaskRecord, endLimit?: number): Promise<void> => {
    while (!closed) {
      const previous = nextByte;
      const slice = await readOutput(target, {
        mode: "head",
        sinceBytes: previous,
        ...(endLimit === undefined ? {} : { endByte: endLimit }),
        bytes: TASK_READ_MAX_BYTES,
      });
      if (closed) return;
      if (slice.endByte <= previous) {
        if (slice.endByte > nextByte) nextByte = slice.endByte;
        return;
      }
      nextByte = slice.endByte;
      if (slice.text !== "") {
        callbacks?.onChunk({
          text: slice.text,
          fromByte: slice.fromByte,
          endByte: slice.endByte,
          totalBytes: slice.totalBytes,
        });
      }
      if (endLimit !== undefined && slice.endByte >= endLimit) return;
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
      lastTask = candidate;
      callbacks?.onStatus(candidate);
    }
  };

  const enqueueTaskUpdate = (next?: BackgroundTaskRecord) => {
    pendingUpdates = pendingUpdates.then(() => handleTaskUpdate(next)).catch(failStream);
  };

  unsubTask = options.observeTask((next) => {
    if (closed) return;
    enqueueTaskUpdate(next);
  });
  const durableNumber = durableTaskIdOf(lastTask.id) as number;
  unsubOutput = subscribeTaskOutput(durableNumber, scheduleDrain);

  return {
    snapshot: { task: fresh, output: initialOutput },
    terminal: false,
    start: (nextCallbacks) => {
      if (closed || started) return;
      started = true;
      callbacks = nextCallbacks;
      pendingUpdates = pendingUpdates
        .then(async () => {
          if (closed || !started) return;
          await drain(lastTask);
        })
        .catch(failStream);
    },
    close,
  };
}
