import type { BackgroundTaskId, ProjectId } from "../ids.ts";
import {
  type AgentRef,
  parseWithSchema,
  type StreamEndEvent,
  StreamEndEventSchema,
  type TaskReadMode,
} from "../schemas/common.ts";
import type { ListTasksQuery } from "../schemas/queries.ts";
import {
  ListProjectTasksResponseSchema,
  type ListTasksResponse,
  ListTasksResponseSchema,
  LookupTaskResponseSchema,
  type ReadTaskResponse,
  ReadTaskResponseSchema,
  type TaskResponse,
  TaskResponseSchema,
  type TaskStreamChunkEvent,
  TaskStreamChunkEventSchema,
} from "../schemas/tasks.ts";
import { agentPath } from "./agent.ts";
import { buildQuery, EeveeApiError, type HttpTransport } from "./transport.ts";

type ListTasksOptions = ListTasksQuery & { readonly signal?: AbortSignal };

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

export function taskLogPath(projectId: ProjectId, ref: AgentRef, taskId: BackgroundTaskId): string {
  return `${agentTaskPath(projectId, ref)}/${encodeURIComponent(taskId)}/log`;
}

function agentTaskPath(projectId: ProjectId, ref: AgentRef): string {
  return `${agentPath(projectId, ref)}/tasks`;
}

export function createTasksClient(transport: HttpTransport) {
  return {
    listProjectTasks(projectId: ProjectId, opts?: ListTasksOptions) {
      const query = buildQuery({ status: opts?.status, limit: opts?.limit });
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/tasks${query}`,
        ListProjectTasksResponseSchema,
        opts?.signal,
      );
    },

    async lookupTask(
      projectId: ProjectId,
      owner: AgentRef | undefined,
      taskId: BackgroundTaskId,
      signal?: AbortSignal,
    ) {
      const { task } = await transport.get(
        `/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`,
        LookupTaskResponseSchema,
        signal,
      );
      if (
        task.id !== taskId ||
        (owner && owner.kind !== task.owner.kind) ||
        (owner?.kind === "worker" &&
          task.owner.kind === "worker" &&
          (task.owner.workerId !== owner.workerId || task.owner.ticketId !== owner.ticketId))
      ) {
        throw new EeveeApiError(404, { code: "task_not_found", message: `Unknown task ${taskId}` });
      }
      return { task };
    },

    listTasks(
      projectId: ProjectId,
      ref: AgentRef,
      opts?: ListTasksOptions,
    ): Promise<ListTasksResponse> {
      const query = buildQuery({ status: opts?.status, limit: opts?.limit });
      return transport.get(
        `${agentTaskPath(projectId, ref)}${query}`,
        ListTasksResponseSchema,
        opts?.signal,
      );
    },

    readTask(
      projectId: ProjectId,
      ref: AgentRef,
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
        `${agentTaskPath(projectId, ref)}/${encodeURIComponent(taskId)}${query}`,
        ReadTaskResponseSchema,
        opts?.signal,
      );
    },

    streamTask(
      projectId: ProjectId,
      ref: AgentRef,
      taskId: BackgroundTaskId,
      opts?: StreamTaskOptions,
    ): AsyncGenerator<TaskStreamEvent> {
      const query = buildQuery({
        mode: opts?.mode,
        bytes: opts?.bytes,
        sinceBytes: opts?.sinceBytes,
      });
      const path = `${agentTaskPath(projectId, ref)}/${encodeURIComponent(taskId)}/stream${query}`;
      return transport.stream<TaskStreamEvent>(
        path,
        { signal: opts?.signal, isTerminal: ({ type }) => type === "end" },
        (event, data) => {
          switch (event) {
            case "snapshot":
              return {
                type: "snapshot",
                ...parseWithSchema(ReadTaskResponseSchema, data, "task snapshot"),
              };
            case "chunk":
              return {
                type: "chunk",
                ...parseWithSchema(TaskStreamChunkEventSchema, data, "task chunk"),
              };
            case "status":
              return {
                type: "status",
                ...parseWithSchema(TaskResponseSchema, data, "task status"),
              };
            case "end":
              return { type: "end", ...parseWithSchema(StreamEndEventSchema, data, "task end") };
            default:
              return undefined;
          }
        },
      );
    },

    killTask(
      projectId: ProjectId,
      ref: AgentRef,
      taskId: BackgroundTaskId,
      signal?: AbortSignal,
    ): Promise<TaskResponse> {
      return transport.post(
        `${agentTaskPath(projectId, ref)}/${encodeURIComponent(taskId)}/kill`,
        TaskResponseSchema,
        undefined,
        signal,
      );
    },

    handoffTask(
      projectId: ProjectId,
      ref: AgentRef,
      taskId: BackgroundTaskId,
      signal?: AbortSignal,
    ): Promise<TaskResponse> {
      return transport.post(
        `${agentTaskPath(projectId, ref)}/${encodeURIComponent(taskId)}/handoff`,
        TaskResponseSchema,
        undefined,
        signal,
      );
    },
  };
}
