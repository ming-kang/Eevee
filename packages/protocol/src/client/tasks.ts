import type { BackgroundTaskId, ProjectId, WorkerId } from "../ids.ts";
import {
  type StreamEndEvent,
  StreamEndEventSchema,
  type TaskReadMode,
  type TicketId,
} from "../schemas/common.ts";
import type { ListProjectTasksQuery, ListTasksQuery } from "../schemas/queries.ts";
import {
  type ListProjectTasksResponse,
  ListProjectTasksResponseSchema,
  type ListTasksResponse,
  ListTasksResponseSchema,
  type ReadTaskResponse,
  ReadTaskResponseSchema,
  type TaskResponse,
  TaskResponseSchema,
  type TaskStreamChunkEvent,
  TaskStreamChunkEventSchema,
} from "../schemas/tasks.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

type ListTasksOptions = ListTasksQuery & { readonly signal?: AbortSignal };
type ListProjectTasksOptions = ListProjectTasksQuery & { readonly signal?: AbortSignal };

type ReadTaskOptions = {
  readonly mode?: TaskReadMode;
  readonly bytes?: number;
  readonly sinceBytes?: number;
  readonly endByte?: number;
  readonly filter?: string;
  readonly contextLines?: number;
  readonly signal?: AbortSignal;
};

type StreamTaskOptions = {
  readonly mode?: TaskReadMode;
  readonly bytes?: number;
  readonly sinceBytes?: number;
  readonly signal?: AbortSignal;
};

export type TaskStreamEvent =
  | ({ readonly type: "snapshot" } & ReadTaskResponse)
  | ({ readonly type: "chunk" } & TaskStreamChunkEvent)
  | ({ readonly type: "status" } & TaskResponse)
  | ({ readonly type: "end" } & StreamEndEvent);

export type TaskOwner =
  | { readonly kind: "router" }
  | { readonly kind: "ticket"; readonly ticketId: TicketId; readonly workerId: WorkerId };

function taskOwnerPath(projectId: ProjectId, owner: TaskOwner): string {
  const project = `/projects/${encodeURIComponent(projectId)}`;
  return owner.kind === "router"
    ? `${project}/router/tasks`
    : `${project}/tickets/${encodeURIComponent(owner.ticketId)}/workers/${encodeURIComponent(owner.workerId)}/tasks`;
}

export function createTasksClient(transport: HttpTransport) {
  return {
    listTasks(
      projectId: ProjectId,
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
      projectId: ProjectId,
      owner: TaskOwner,
      taskId: BackgroundTaskId,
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
      projectId: ProjectId,
      owner: TaskOwner,
      taskId: BackgroundTaskId,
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
            return {
              type: "snapshot",
              ...transport.decodeSseEvent(sse, ReadTaskResponseSchema, "task snapshot SSE payload"),
            };
          }
          if (sse.event === "chunk") {
            return {
              type: "chunk",
              ...transport.decodeSseEvent(
                sse,
                TaskStreamChunkEventSchema,
                "task chunk SSE payload",
              ),
            };
          }
          if (sse.event === "status") {
            return {
              type: "status",
              ...transport.decodeSseEvent(sse, TaskResponseSchema, "task status SSE payload"),
            };
          }
          if (sse.event === "end") {
            return {
              type: "end",
              ...transport.decodeSseEvent(sse, StreamEndEventSchema, "task end SSE payload"),
            };
          }
          return undefined;
        },
      );
    },

    killTask(
      projectId: ProjectId,
      owner: TaskOwner,
      taskId: BackgroundTaskId,
      signal?: AbortSignal,
    ): Promise<TaskResponse> {
      return transport.post(
        `${taskOwnerPath(projectId, owner)}/${encodeURIComponent(taskId)}/kill`,
        TaskResponseSchema,
        undefined,
        signal,
      );
    },

    listProjectTasks(
      projectId: ProjectId,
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
