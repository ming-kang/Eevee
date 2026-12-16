import {
  type StreamEndEvent,
  StreamEndEventSchema,
  type TaskReadMode,
  type TicketId,
} from "../schemas/common.ts";
import type { ListProjectTasksQuery, ListTasksQuery } from "../schemas/queries.ts";
import {
  type BackgroundTaskRecord,
  type KillTaskResponse,
  KillTaskResponseSchema,
  type ListProjectTasksResponse,
  ListProjectTasksResponseSchema,
  type ListTasksResponse,
  ListTasksResponseSchema,
  type OutputSlice,
  type ReadTaskResponse,
  ReadTaskResponseSchema,
  TaskStreamChunkEventSchema,
  TaskStreamSnapshotEventSchema,
  TaskStreamStatusEventSchema,
} from "../schemas/tasks.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

export type ListTasksOptions = ListTasksQuery & { readonly signal?: AbortSignal };
export type ListProjectTasksOptions = ListProjectTasksQuery & { readonly signal?: AbortSignal };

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

export type TaskOwner =
  | { readonly kind: "router" }
  | { readonly kind: "ticket"; readonly ticketId: TicketId; readonly conversationId: number };

export function taskOwnerPath(projectId: string, owner: TaskOwner): string {
  const project = `/projects/${encodeURIComponent(projectId)}`;
  return owner.kind === "router"
    ? `${project}/router/tasks`
    : `${project}/tickets/${encodeURIComponent(owner.ticketId)}/workers/${owner.conversationId}/tasks`;
}

export function createTasksClient(transport: HttpTransport) {
  return {
    listTasks(
      projectId: string,
      owner: TaskOwner,
      opts?: ListTasksOptions,
    ): Promise<ListTasksResponse> {
      const query = buildQuery({ status: opts?.status, limit: opts?.limit });
      return transport.get(
        `${taskOwnerPath(projectId, owner)}${query}`,
        ListTasksResponseSchema,
        opts?.signal,
      );
    },

    readTask(
      projectId: string,
      owner: TaskOwner,
      taskId: string,
      opts?: ReadTaskOptions,
    ): Promise<ReadTaskResponse> {
      const query = buildQuery({
        mode: opts?.mode,
        bytes: opts?.bytes,
        sinceBytes: opts?.sinceBytes,
        endByte: opts?.endByte,
        filter: opts?.filter,
        contextLines: opts?.contextLines,
      });
      return transport.get(
        `${taskOwnerPath(projectId, owner)}/${encodeURIComponent(taskId)}${query}`,
        ReadTaskResponseSchema,
        opts?.signal,
      );
    },

    streamTask(
      projectId: string,
      owner: TaskOwner,
      taskId: string,
      opts?: StreamTaskOptions,
    ): AsyncGenerator<TaskStreamEvent> {
      const query = buildQuery({
        mode: opts?.mode,
        bytes: opts?.bytes,
        sinceBytes: opts?.sinceBytes,
      });
      const path = `${taskOwnerPath(projectId, owner)}/${encodeURIComponent(taskId)}/stream${query}`;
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

    killTask(
      projectId: string,
      owner: TaskOwner,
      taskId: string,
      signal?: AbortSignal,
    ): Promise<KillTaskResponse> {
      return transport.post(
        `${taskOwnerPath(projectId, owner)}/${encodeURIComponent(taskId)}/kill`,
        KillTaskResponseSchema,
        undefined,
        signal,
      );
    },

    listProjectTasks(
      projectId: string,
      opts?: ListProjectTasksOptions,
    ): Promise<ListProjectTasksResponse> {
      const query = buildQuery({
        status: opts?.status,
        limit: opts?.limit,
        ticketId: opts?.ticketId,
      });
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/tasks${query}`,
        ListProjectTasksResponseSchema,
        opts?.signal,
      );
    },
  };
}

export type TasksClient = ReturnType<typeof createTasksClient>;
