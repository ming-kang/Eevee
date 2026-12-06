import {
  type StreamEndEvent,
  StreamEndEventSchema,
  type TaskListStatusFilter,
  type TaskReadMode,
  type WorkerId,
} from "../schemas/common.ts";
import type { ListEntriesResponse } from "../schemas/conversation.ts";
import {
  type BackgroundTaskRecord,
  type KillWorkerTaskResponse,
  KillWorkerTaskResponseSchema,
  type ListWorkerTasksResponse,
  ListWorkerTasksResponseSchema,
  type OutputSlice,
  type ReadWorkerTaskResponse,
  ReadWorkerTaskResponseSchema,
  TaskStreamChunkEventSchema,
  TaskStreamSnapshotEventSchema,
  TaskStreamStatusEventSchema,
} from "../schemas/tasks.ts";
import {
  type DispatchWorkerRequest,
  ListWorkersResponseSchema,
  type MessageWorkerRequest,
  WorkerResponseSchema,
} from "../schemas/worker.ts";
import {
  type ConversationStreamEvent,
  type ListEntriesOptions,
  listConversationEntries,
  type StreamConversationOptions,
  streamConversationView,
} from "./conversation-stream.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

export type ListTasksOptions = {
  readonly status?: TaskListStatusFilter;
  readonly limit?: number;
  readonly signal?: AbortSignal;
};

export type ReadTaskOptions = {
  readonly mode?: TaskReadMode;
  readonly bytes?: number;
  readonly sinceBytes?: number;
  readonly endByte?: number;
  readonly filter?: string;
  readonly contextLines?: number;
  readonly signal?: AbortSignal;
};

export type StreamTaskOptions = {
  readonly mode?: TaskReadMode;
  readonly bytes?: number;
  readonly sinceBytes?: number;
  readonly signal?: AbortSignal;
};

export type TaskStreamEvent =
  | {
      readonly type: "snapshot";
      readonly task: BackgroundTaskRecord;
      readonly output: OutputSlice;
    }
  | {
      readonly type: "chunk";
      readonly text: string;
      readonly fromByte: number;
      readonly endByte: number;
      readonly totalBytes: number;
    }
  | { readonly type: "status"; readonly task: BackgroundTaskRecord }
  | {
      readonly type: "end";
      readonly reason: StreamEndEvent["reason"];
      readonly message?: string;
    };

function workerBasePath(projectId: string, workerId: WorkerId): string {
  return `/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}`;
}

export function createWorkersClient(transport: HttpTransport) {
  return {
    listWorkers(projectId: string, signal?: AbortSignal) {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/workers`,
        ListWorkersResponseSchema,
        signal,
      );
    },

    getWorker(projectId: string, workerId: WorkerId, signal?: AbortSignal) {
      return transport.get(workerBasePath(projectId, workerId), WorkerResponseSchema, signal);
    },

    dispatchWorker(projectId: string, input: DispatchWorkerRequest, signal?: AbortSignal) {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/workers`,
        WorkerResponseSchema,
        input,
        signal,
      );
    },

    messageWorker(
      projectId: string,
      workerId: WorkerId,
      input: MessageWorkerRequest,
      signal?: AbortSignal,
    ) {
      return transport.post(
        `${workerBasePath(projectId, workerId)}/messages`,
        WorkerResponseSchema,
        input,
        signal,
      );
    },

    stopWorker(projectId: string, workerId: WorkerId, signal?: AbortSignal) {
      return transport.post(
        `${workerBasePath(projectId, workerId)}/stop`,
        WorkerResponseSchema,
        undefined,
        signal,
      );
    },

    listWorkerEntries(
      projectId: string,
      workerId: WorkerId,
      opts?: ListEntriesOptions,
    ): Promise<ListEntriesResponse> {
      return listConversationEntries(
        transport,
        `${workerBasePath(projectId, workerId)}/entries`,
        opts,
      );
    },

    streamWorker(
      projectId: string,
      workerId: WorkerId,
      opts?: StreamConversationOptions,
    ): AsyncGenerator<ConversationStreamEvent> {
      return streamConversationView(
        transport,
        `${workerBasePath(projectId, workerId)}/stream`,
        opts,
      );
    },

    listWorkerTasks(
      projectId: string,
      workerId: WorkerId,
      opts?: ListTasksOptions,
    ): Promise<ListWorkerTasksResponse> {
      const query = buildQuery({ status: opts?.status, limit: opts?.limit });
      return transport.get(
        `${workerBasePath(projectId, workerId)}/tasks${query}`,
        ListWorkerTasksResponseSchema,
        opts?.signal,
      );
    },

    readWorkerTask(
      projectId: string,
      workerId: WorkerId,
      taskId: string,
      opts?: ReadTaskOptions,
    ): Promise<ReadWorkerTaskResponse> {
      const query = buildQuery({
        mode: opts?.mode,
        bytes: opts?.bytes,
        sinceBytes: opts?.sinceBytes,
        endByte: opts?.endByte,
        filter: opts?.filter,
        contextLines: opts?.contextLines,
      });
      return transport.get(
        `${workerBasePath(projectId, workerId)}/tasks/${encodeURIComponent(taskId)}${query}`,
        ReadWorkerTaskResponseSchema,
        opts?.signal,
      );
    },

    streamWorkerTask(
      projectId: string,
      workerId: WorkerId,
      taskId: string,
      opts?: StreamTaskOptions,
    ): AsyncGenerator<TaskStreamEvent> {
      const query = buildQuery({
        mode: opts?.mode,
        bytes: opts?.bytes,
        sinceBytes: opts?.sinceBytes,
      });
      const path = `${workerBasePath(projectId, workerId)}/tasks/${encodeURIComponent(taskId)}/stream${query}`;
      return transport.streamDecodedSse<TaskStreamEvent>(
        path,
        { signal: opts?.signal, isTerminal: (event) => event.type === "end" },
        (sse) => {
          if (sse.event === "snapshot") {
            const parsed = transport.decodeSseEvent(
              sse,
              TaskStreamSnapshotEventSchema,
              "task snapshot SSE payload",
            );
            return { type: "snapshot", task: parsed.task, output: parsed.output };
          }
          if (sse.event === "chunk") {
            const parsed = transport.decodeSseEvent(
              sse,
              TaskStreamChunkEventSchema,
              "task chunk SSE payload",
            );
            return {
              type: "chunk",
              text: parsed.text,
              fromByte: parsed.fromByte,
              endByte: parsed.endByte,
              totalBytes: parsed.totalBytes,
            };
          }
          if (sse.event === "status") {
            const parsed = transport.decodeSseEvent(
              sse,
              TaskStreamStatusEventSchema,
              "task status SSE payload",
            );
            return { type: "status", task: parsed.task };
          }
          if (sse.event === "end") {
            const parsed = transport.decodeSseEvent(
              sse,
              StreamEndEventSchema,
              "task end SSE payload",
            );
            return {
              type: "end",
              reason: parsed.reason,
              ...(parsed.message === undefined ? {} : { message: parsed.message }),
            };
          }
          return undefined;
        },
      );
    },

    killWorkerTask(
      projectId: string,
      workerId: WorkerId,
      taskId: string,
      signal?: AbortSignal,
    ): Promise<KillWorkerTaskResponse> {
      return transport.post(
        `${workerBasePath(projectId, workerId)}/tasks/${encodeURIComponent(taskId)}/kill`,
        KillWorkerTaskResponseSchema,
        undefined,
        signal,
      );
    },
  };
}

export type WorkersClient = ReturnType<typeof createWorkersClient>;
