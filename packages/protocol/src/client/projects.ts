import { type ProjectId, type StreamEndEvent, StreamEndEventSchema } from "../schemas/common.ts";
import {
  type CreateProjectRequest,
  type CreateProjectResponse,
  CreateProjectResponseSchema,
  type DeleteProjectResponse,
  DeleteProjectResponseSchema,
  type GetProjectResponse,
  GetProjectResponseSchema,
  type ListProjectFilesResponse,
  ListProjectFilesResponseSchema,
  type ListProjectsResponse,
  ListProjectsResponseSchema,
  type MemoryForestResponse,
  MemoryForestResponseSchema,
  type MemorySearchQueryOptions,
  type MemorySearchResponse,
  MemorySearchResponseSchema,
  type MemorySpanZoomResponse,
  MemorySpanZoomResponseSchema,
  type ProjectActivitySummary,
  type ProjectDailyUsageResponse,
  ProjectDailyUsageResponseSchema,
  type ProjectFileTreeResponse,
  ProjectFileTreeResponseSchema,
  type ProjectGitStatusResponse,
  ProjectGitStatusResponseSchema,
  type ProjectMemoryResponse,
  ProjectMemoryResponseSchema,
  type ProjectState,
  ProjectStateRemovedEventSchema,
  ProjectStateSchema,
  ProjectSummariesSnapshotEventSchema,
  ProjectSummaryRemovedEventSchema,
  ProjectSummaryUpdateEventSchema,
  type ProjectUsageResponse,
  ProjectUsageResponseSchema,
  type PutProjectMemoryRequest,
  type UpdateProjectRequest,
  type WorkspaceFile,
  type WorkspaceGitDiffResponse,
  WorkspaceGitDiffResponseSchema,
  type WriteWorkspaceFileResponse,
  WriteWorkspaceFileResponseSchema,
} from "../schemas/project.ts";
import { type ListProjectTasksResponse, ListProjectTasksResponseSchema } from "../schemas/tasks.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";
import type { ListTasksOptions } from "./workers.ts";

export type ProjectStateStreamEvent =
  | { readonly type: "state"; readonly state: ProjectState }
  | { readonly type: "removed"; readonly projectId: ProjectId }
  | {
      readonly type: "end";
      readonly reason: StreamEndEvent["reason"];
      readonly message?: string;
    };

export type ProjectSummariesStreamEvent =
  | {
      readonly type: "snapshot";
      readonly summaries: Record<string, ProjectActivitySummary>;
    }
  | {
      readonly type: "summary";
      readonly projectId: ProjectId;
      readonly summary: ProjectActivitySummary;
    }
  | { readonly type: "removed"; readonly projectId: ProjectId }
  | {
      readonly type: "end";
      readonly reason: StreamEndEvent["reason"];
      readonly message?: string;
    };

export type StreamProjectStateOptions = { readonly signal?: AbortSignal };
export type StreamProjectSummariesOptions = { readonly signal?: AbortSignal };

export type ListProjectFilesOptions = {
  readonly q?: string;
  readonly workspace?: number;
  readonly limit?: number;
  readonly signal?: AbortSignal;
};

export type ListProjectFileTreeOptions = {
  readonly workspace?: number;
  readonly refresh?: boolean;
  readonly signal?: AbortSignal;
};

export function createProjectsClient(transport: HttpTransport) {
  return {
    listProjects(signal?: AbortSignal): Promise<ListProjectsResponse> {
      return transport.get("/projects", ListProjectsResponseSchema, signal);
    },

    createProject(
      input: CreateProjectRequest,
      signal?: AbortSignal,
    ): Promise<CreateProjectResponse> {
      return transport.post("/projects", CreateProjectResponseSchema, input, signal);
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

    getProjectState(projectId: string, signal?: AbortSignal): Promise<ProjectState> {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/state`,
        ProjectStateSchema,
        signal,
      );
    },

    streamProjectState(
      projectId: string,
      opts?: StreamProjectStateOptions,
    ): AsyncGenerator<ProjectStateStreamEvent> {
      const path = `/projects/${encodeURIComponent(projectId)}/state/stream`;
      return transport.streamDecodedSse<ProjectStateStreamEvent>(
        path,
        {
          signal: opts?.signal,
          isTerminal: (event) => event.type === "end" || event.type === "removed",
        },
        (sse) => {
          if (sse.event === "state") {
            const state = transport.decodeSseEvent(
              sse,
              ProjectStateSchema,
              "project state SSE payload",
            );
            return { type: "state", state };
          }
          if (sse.event === "removed") {
            const parsed = transport.decodeSseEvent(
              sse,
              ProjectStateRemovedEventSchema,
              "project state removed SSE payload",
            );
            return { type: "removed", projectId: parsed.projectId };
          }
          if (sse.event === "end") {
            const end = transport.decodeSseEvent(
              sse,
              StreamEndEventSchema,
              "project state end SSE payload",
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

    streamProjectSummaries(
      opts?: StreamProjectSummariesOptions,
    ): AsyncGenerator<ProjectSummariesStreamEvent> {
      const path = "/projects/summary/stream";
      return transport.streamDecodedSse<ProjectSummariesStreamEvent>(
        path,
        { signal: opts?.signal, isTerminal: (event) => event.type === "end" },
        (sse) => {
          if (sse.event === "snapshot") {
            const parsed = transport.decodeSseEvent(
              sse,
              ProjectSummariesSnapshotEventSchema,
              "project summaries snapshot SSE payload",
            );
            return { type: "snapshot", summaries: parsed.summaries };
          }
          if (sse.event === "summary") {
            const parsed = transport.decodeSseEvent(
              sse,
              ProjectSummaryUpdateEventSchema,
              "project summary update SSE payload",
            );
            return { type: "summary", projectId: parsed.projectId, summary: parsed.summary };
          }
          if (sse.event === "removed") {
            const parsed = transport.decodeSseEvent(
              sse,
              ProjectSummaryRemovedEventSchema,
              "project summary removed SSE payload",
            );
            return { type: "removed", projectId: parsed.projectId };
          }
          if (sse.event === "end") {
            const end = transport.decodeSseEvent(
              sse,
              StreamEndEventSchema,
              "project summaries end SSE payload",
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

    getProjectMemoryForest(id: string, signal?: AbortSignal): Promise<MemoryForestResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(id)}/memory/forest`,
        MemoryForestResponseSchema,
        signal,
      );
    },

    getProjectMemorySpan(
      id: string,
      span: string,
      signal?: AbortSignal,
    ): Promise<MemorySpanZoomResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(id)}/memory/spans/${encodeURIComponent(span)}`,
        MemorySpanZoomResponseSchema,
        signal,
      );
    },

    searchProjectMemory(
      id: string,
      query: string,
      options?: MemorySearchQueryOptions,
      signal?: AbortSignal,
    ): Promise<MemorySearchResponse> {
      const qs = new URLSearchParams({ q: query });
      if (options?.before !== undefined) qs.set("before", String(options.before));
      if (options?.limit !== undefined) qs.set("limit", String(options.limit));
      if (options?.kind !== undefined) qs.set("kind", options.kind);
      if (options?.since !== undefined) qs.set("since", String(options.since));
      if (options?.until !== undefined) qs.set("until", String(options.until));
      if (options?.match !== undefined) qs.set("match", options.match);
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

    getProjectDailyUsage(id: string, signal?: AbortSignal): Promise<ProjectDailyUsageResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(id)}/usage/daily`,
        ProjectDailyUsageResponseSchema,
        signal,
      );
    },

    listProjectFiles(
      projectId: string,
      opts?: ListProjectFilesOptions,
    ): Promise<ListProjectFilesResponse> {
      const query = buildQuery({ q: opts?.q, limit: opts?.limit, workspace: opts?.workspace });
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/files${query}`,
        ListProjectFilesResponseSchema,
        opts?.signal,
      );
    },

    listProjectFileTree(
      projectId: string,
      opts?: ListProjectFileTreeOptions,
    ): Promise<ProjectFileTreeResponse> {
      const query = buildQuery({ workspace: opts?.workspace, refresh: opts?.refresh });
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/files/tree${query}`,
        ProjectFileTreeResponseSchema,
        opts?.signal,
      );
    },

    listProjectTasks(
      projectId: string,
      opts?: ListTasksOptions,
    ): Promise<ListProjectTasksResponse> {
      const query = buildQuery({ status: opts?.status, limit: opts?.limit });
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/tasks${query}`,
        ListProjectTasksResponseSchema,
        opts?.signal,
      );
    },

    writeWorkspaceFile(
      projectId: string,
      file: Pick<WorkspaceFile, "workspace" | "path">,
      content: string,
      opts?: { readonly expectedMtime?: number; readonly signal?: AbortSignal },
    ): Promise<WriteWorkspaceFileResponse> {
      const query = buildQuery({
        workspace: file.workspace,
        relPath: file.path,
        expectedMtime: opts?.expectedMtime,
      });
      return transport.putText(
        `/projects/${encodeURIComponent(projectId)}/files/raw${query}`,
        WriteWorkspaceFileResponseSchema,
        content,
        opts?.signal,
      );
    },

    getProjectGitStatus(
      projectId: string,
      signal?: AbortSignal,
    ): Promise<ProjectGitStatusResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/files/git-status`,
        ProjectGitStatusResponseSchema,
        signal,
      );
    },

    getWorkspaceGitDiff(
      projectId: string,
      file: { readonly workspace: number; readonly relPath: string },
      signal?: AbortSignal,
    ): Promise<WorkspaceGitDiffResponse> {
      const query = buildQuery({ workspace: file.workspace, relPath: file.relPath });
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/files/git-diff${query}`,
        WorkspaceGitDiffResponseSchema,
        signal,
      );
    },
  };
}

export type ProjectsClient = ReturnType<typeof createProjectsClient>;
