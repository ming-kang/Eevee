import {
  type QuestionId,
  type StreamEndEvent,
  StreamEndEventSchema,
  type TaskListStatusFilter,
  type TaskReadMode,
  type TicketId,
  type WorkerId,
} from "../schemas/common.ts";
import {
  AllBoardsRemovedEventSchema,
  AllBoardsSnapshotEventSchema,
  AllBoardsUpdateEventSchema,
  type AnswerQuestionRequest,
  type AnswerQuestionResponse,
  AnswerQuestionResponseSchema,
  type BackgroundTaskRecordPayload,
  type BoardViewPayload,
  BoardViewSchema,
  type CreateProjectRequest,
  type CreateProjectResponse,
  CreateProjectResponseSchema,
  type CreateTicketRequest,
  type DeleteProjectResponse,
  DeleteProjectResponseSchema,
  type DeleteTicketResponse,
  DeleteTicketResponseSchema,
  type GetProjectResponse,
  GetProjectResponseSchema,
  type KillWorkerTaskResponse,
  KillWorkerTaskResponseSchema,
  type ListProjectFilesResponse,
  ListProjectFilesResponseSchema,
  type ListProjectsResponse,
  ListProjectsResponseSchema,
  type ListProjectTasksResponse,
  ListProjectTasksResponseSchema,
  type ListWorkerTasksResponse,
  ListWorkerTasksResponseSchema,
  type MemoryForestResponse,
  MemoryForestResponseSchema,
  type MemorySearchResponse,
  MemorySearchResponseSchema,
  type OutputSlice,
  type ProjectMemoryResponse,
  ProjectMemoryResponseSchema,
  type ProjectUsageResponse,
  ProjectUsageResponseSchema,
  type PutProjectMemoryRequest,
  type ReadWorkerTaskResponse,
  ReadWorkerTaskResponseSchema,
  type SpawnWorkerRequest,
  type SpawnWorkerResponse,
  SpawnWorkerResponseSchema,
  TaskStreamChunkEventSchema,
  TaskStreamSnapshotEventSchema,
  TaskStreamStatusEventSchema,
  type TicketResponse,
  TicketResponseSchema,
  type UpdateProjectRequest,
  type UpdateTicketRequest,
  type UpdateWorkerRequest,
  type WorkerResponse,
  WorkerResponseSchema,
} from "../schemas/project.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

export type BoardStreamEvent =
  | { readonly type: "board"; readonly board: BoardViewPayload }
  | {
      readonly type: "end";
      readonly reason: StreamEndEvent["reason"];
      readonly message?: string;
    };

export type AllBoardsStreamEvent =
  | { readonly type: "snapshot"; readonly boards: Record<string, BoardViewPayload> }
  | {
      readonly type: "board";
      readonly projectId: string;
      readonly board: BoardViewPayload;
    }
  | { readonly type: "removed"; readonly projectId: string }
  | {
      readonly type: "end";
      readonly reason: StreamEndEvent["reason"];
      readonly message?: string;
    };

export type StreamBoardOptions = { readonly signal?: AbortSignal };

export type ReadWorkerTaskOptions = {
  readonly mode?: TaskReadMode;
  readonly bytes?: number;
  readonly sinceBytes?: number;
  readonly endByte?: number;
  readonly filter?: string;
  readonly contextLines?: number;
  readonly signal?: AbortSignal;
};

export type ListWorkerTasksOptions = {
  readonly status?: TaskListStatusFilter;
  readonly limit?: number;
  readonly signal?: AbortSignal;
};

export type ListProjectFilesOptions = {
  readonly q?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
};

export type StreamWorkerTaskOptions = {
  readonly mode?: TaskReadMode;
  readonly bytes?: number;
  readonly sinceBytes?: number;
  readonly signal?: AbortSignal;
};

export type TaskStreamEvent =
  | {
      readonly type: "snapshot";
      readonly task: BackgroundTaskRecordPayload;
      readonly output: OutputSlice;
    }
  | {
      readonly type: "chunk";
      readonly text: string;
      readonly fromByte: number;
      readonly endByte: number;
      readonly totalBytes: number;
    }
  | { readonly type: "status"; readonly task: BackgroundTaskRecordPayload }
  | {
      readonly type: "end";
      readonly reason: StreamEndEvent["reason"];
      readonly message?: string;
    };

export function createProjectsClient(transport: HttpTransport) {
  return {
    createProject(
      input: CreateProjectRequest,
      signal?: AbortSignal,
    ): Promise<CreateProjectResponse> {
      return transport.post("/projects", CreateProjectResponseSchema, input, signal);
    },

    listProjects(signal?: AbortSignal): Promise<ListProjectsResponse> {
      return transport.get("/projects", ListProjectsResponseSchema, signal);
    },

    getProject(id: string, signal?: AbortSignal): Promise<GetProjectResponse> {
      return transport.get(`/projects/${encodeURIComponent(id)}`, GetProjectResponseSchema, signal);
    },

    updateProject(
      id: string,
      input: UpdateProjectRequest,
      signal?: AbortSignal,
    ): Promise<GetProjectResponse> {
      return transport.patch(
        `/projects/${encodeURIComponent(id)}`,
        GetProjectResponseSchema,
        input,
        signal,
      );
    },

    deleteProject(id: string, signal?: AbortSignal): Promise<DeleteProjectResponse> {
      return transport.del(
        `/projects/${encodeURIComponent(id)}`,
        DeleteProjectResponseSchema,
        signal,
      );
    },

    getProjectMemory(id: string, signal?: AbortSignal): Promise<ProjectMemoryResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(id)}/memory`,
        ProjectMemoryResponseSchema,
        signal,
      );
    },

    putProjectMemory(
      id: string,
      input: PutProjectMemoryRequest,
      signal?: AbortSignal,
    ): Promise<ProjectMemoryResponse> {
      return transport.put(
        `/projects/${encodeURIComponent(id)}/memory`,
        ProjectMemoryResponseSchema,
        input,
        signal,
      );
    },

    getProjectMemoryForest(
      id: string,
      options?: { readonly span?: string },
      signal?: AbortSignal,
    ): Promise<MemoryForestResponse> {
      const qs = new URLSearchParams();
      if (options?.span !== undefined && options.span.trim() !== "") {
        qs.set("span", options.span.trim());
      }
      const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
      return transport.get(
        `/projects/${encodeURIComponent(id)}/memory/forest${suffix}`,
        MemoryForestResponseSchema,
        signal,
      );
    },

    searchProjectMemory(
      id: string,
      query: string,
      options?: { readonly before?: number; readonly limit?: number },
      signal?: AbortSignal,
    ): Promise<MemorySearchResponse> {
      const qs = new URLSearchParams({ q: query });
      if (options?.before !== undefined) qs.set("before", String(options.before));
      if (options?.limit !== undefined) qs.set("limit", String(options.limit));
      return transport.get(
        `/projects/${encodeURIComponent(id)}/memory/search?${qs.toString()}`,
        MemorySearchResponseSchema,
        signal,
      );
    },

    getProjectUsage(id: string, signal?: AbortSignal): Promise<ProjectUsageResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(id)}/usage`,
        ProjectUsageResponseSchema,
        signal,
      );
    },

    answerQuestion(
      projectId: string,
      questionId: QuestionId,
      input: AnswerQuestionRequest,
      signal?: AbortSignal,
    ): Promise<AnswerQuestionResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/questions/${encodeURIComponent(questionId)}/answer`,
        AnswerQuestionResponseSchema,
        input,
        signal,
      );
    },

    createTicket(
      projectId: string,
      input: CreateTicketRequest,
      signal?: AbortSignal,
    ): Promise<TicketResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/tickets`,
        TicketResponseSchema,
        input,
        signal,
      );
    },

    updateTicket(
      projectId: string,
      ticketId: TicketId,
      input: UpdateTicketRequest,
      signal?: AbortSignal,
    ): Promise<TicketResponse> {
      return transport.patch(
        `/projects/${encodeURIComponent(projectId)}/tickets/${encodeURIComponent(ticketId)}`,
        TicketResponseSchema,
        input,
        signal,
      );
    },

    deleteTicket(
      projectId: string,
      ticketId: TicketId,
      signal?: AbortSignal,
    ): Promise<DeleteTicketResponse> {
      return transport.del(
        `/projects/${encodeURIComponent(projectId)}/tickets/${encodeURIComponent(ticketId)}`,
        DeleteTicketResponseSchema,
        signal,
      );
    },

    listProjectFiles(
      projectId: string,
      opts?: ListProjectFilesOptions,
    ): Promise<ListProjectFilesResponse> {
      const query = buildQuery({ q: opts?.q, limit: opts?.limit });
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/files${query}`,
        ListProjectFilesResponseSchema,
        opts?.signal,
      );
    },

    listProjectTasks(
      projectId: string,
      opts?: ListWorkerTasksOptions,
    ): Promise<ListProjectTasksResponse> {
      const query = buildQuery({ status: opts?.status, limit: opts?.limit });
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/tasks${query}`,
        ListProjectTasksResponseSchema,
        opts?.signal,
      );
    },

    listWorkerTasks(
      projectId: string,
      workerId: WorkerId,
      opts?: ListWorkerTasksOptions,
    ): Promise<ListWorkerTasksResponse> {
      const query = buildQuery({ status: opts?.status, limit: opts?.limit });
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}/tasks${query}`,
        ListWorkerTasksResponseSchema,
        opts?.signal,
      );
    },

    readWorkerTask(
      projectId: string,
      workerId: WorkerId,
      taskId: string,
      opts?: ReadWorkerTaskOptions,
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
        `/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}/tasks/${encodeURIComponent(taskId)}${query}`,
        ReadWorkerTaskResponseSchema,
        opts?.signal,
      );
    },

    streamWorkerTask(
      projectId: string,
      workerId: WorkerId,
      taskId: string,
      opts?: StreamWorkerTaskOptions,
    ): AsyncGenerator<TaskStreamEvent> {
      const query = buildQuery({
        mode: opts?.mode,
        bytes: opts?.bytes,
        sinceBytes: opts?.sinceBytes,
      });
      const path = `/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}/tasks/${encodeURIComponent(taskId)}/stream${query}`;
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
        `/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}/tasks/${encodeURIComponent(taskId)}/kill`,
        KillWorkerTaskResponseSchema,
        undefined,
        signal,
      );
    },

    getBoard(projectId: string, signal?: AbortSignal): Promise<BoardViewPayload> {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/board`,
        BoardViewSchema,
        signal,
      );
    },

    streamBoard(projectId: string, opts?: StreamBoardOptions): AsyncGenerator<BoardStreamEvent> {
      const path = `/projects/${encodeURIComponent(projectId)}/board/stream`;
      return transport.streamDecodedSse<BoardStreamEvent>(
        path,
        { signal: opts?.signal, isTerminal: (event) => event.type === "end" },
        (sse) => {
          if (sse.event === "board") {
            const board = transport.decodeSseEvent(sse, BoardViewSchema, "board SSE payload");
            return { type: "board", board };
          }
          if (sse.event === "end") {
            const end = transport.decodeSseEvent(
              sse,
              StreamEndEventSchema,
              "board end SSE payload",
            );
            return {
              type: "end",
              reason: end.reason,
              ...(end.message === undefined ? {} : { message: end.message }),
            };
          }
          return undefined;
        },
      );
    },

    spawnWorker(
      projectId: string,
      input: SpawnWorkerRequest,
      signal?: AbortSignal,
    ): Promise<SpawnWorkerResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/workers`,
        SpawnWorkerResponseSchema,
        input,
        signal,
      );
    },

    updateWorker(
      projectId: string,
      workerId: WorkerId,
      input: UpdateWorkerRequest,
      signal?: AbortSignal,
    ): Promise<WorkerResponse> {
      return transport.patch(
        `/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}`,
        WorkerResponseSchema,
        input,
        signal,
      );
    },

    closeWorker(
      projectId: string,
      workerId: WorkerId,
      signal?: AbortSignal,
    ): Promise<WorkerResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}/close`,
        WorkerResponseSchema,
        undefined,
        signal,
      );
    },

    streamAllBoards(opts?: StreamBoardOptions): AsyncGenerator<AllBoardsStreamEvent> {
      const path = "/boards/stream";
      return transport.streamDecodedSse<AllBoardsStreamEvent>(
        path,
        { signal: opts?.signal, isTerminal: (event) => event.type === "end" },
        (sse) => {
          if (sse.event === "snapshot") {
            const parsed = transport.decodeSseEvent(
              sse,
              AllBoardsSnapshotEventSchema,
              "boards snapshot SSE payload",
            );
            return { type: "snapshot", boards: parsed.boards };
          }
          if (sse.event === "board") {
            const parsed = transport.decodeSseEvent(
              sse,
              AllBoardsUpdateEventSchema,
              "boards update SSE payload",
            );
            return { type: "board", projectId: parsed.projectId, board: parsed.board };
          }
          if (sse.event === "removed") {
            const parsed = transport.decodeSseEvent(
              sse,
              AllBoardsRemovedEventSchema,
              "boards removed SSE payload",
            );
            return { type: "removed", projectId: parsed.projectId };
          }
          if (sse.event === "end") {
            const end = transport.decodeSseEvent(
              sse,
              StreamEndEventSchema,
              "boards end SSE payload",
            );
            return {
              type: "end",
              reason: end.reason,
              ...(end.message === undefined ? {} : { message: end.message }),
            };
          }
          return undefined;
        },
      );
    },
  };
}

export type ProjectsClient = ReturnType<typeof createProjectsClient>;
