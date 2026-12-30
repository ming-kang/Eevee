import type { WorkspaceKey } from "../eevee-links.ts";
import {
  type OkResponse,
  OkResponseSchema,
  type ProjectId,
  parseWithSchema,
  type StreamEndEvent,
  StreamEndEventSchema,
} from "../schemas/common.ts";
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
  type OpenWorkspaceFileRequest,
  type ProjectActivitySummary,
  type ProjectDirectoryResponse,
  ProjectDirectoryResponseSchema,
  type ProjectFileTreeResponse,
  ProjectFileTreeResponseSchema,
  type ProjectGitStatusResponse,
  ProjectGitStatusResponseSchema,
  type ProjectHistoryPage,
  ProjectHistoryPageSchema,
  ProjectSettingsUpdatedEventSchema,
  ProjectSnapshotFrameSchema,
  type ProjectState,
  ProjectStateRemovedEventSchema,
  ProjectStateSchema,
  ProjectSummariesSnapshotEventSchema,
  ProjectSummaryRemovedEventSchema,
  ProjectSummaryUpdateEventSchema,
  type ProjectTicketUsageResponse,
  ProjectTicketUsageResponseSchema,
  type ProjectUsageResponse,
  ProjectUsageResponseSchema,
  type ResolveProjectFileResponse,
  ResolveProjectFileResponseSchema,
  type UpdateProjectRequest,
  type WorkspaceGitDiffResponse,
  WorkspaceGitDiffResponseSchema,
  type WriteWorkspaceFileResponse,
  WriteWorkspaceFileResponseSchema,
} from "../schemas/project.ts";
import type {
  ProjectDirectoryQuery,
  ProjectHistoryCursor,
  ResolveProjectFileQuery,
} from "../schemas/queries.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

export type ProjectEventsStreamEvent =
  | { readonly type: "snapshot"; readonly state: ProjectState }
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
  | { readonly type: "updated"; readonly projectId: ProjectId }
  | { readonly type: "removed"; readonly projectId: ProjectId }
  | {
      readonly type: "end";
      readonly reason: StreamEndEvent["reason"];
      readonly message?: string;
    };

type StreamProjectEventsOptions = {
  readonly signal?: AbortSignal;
};
type StreamProjectSummariesOptions = { readonly signal?: AbortSignal };

type ListProjectFilesOptions = {
  readonly q?: string;
  readonly workspace?: WorkspaceKey;
  readonly limit?: number;
  readonly signal?: AbortSignal;
};

type ListProjectFileTreeOptions = {
  readonly workspace?: WorkspaceKey;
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

    getProject(id: ProjectId, signal?: AbortSignal): Promise<GetProjectResponse> {
      return transport.get(`/projects/${encodeURIComponent(id)}`, GetProjectResponseSchema, signal);
    },

    updateProject(
      id: ProjectId,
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

    deleteProject(id: ProjectId, signal?: AbortSignal): Promise<DeleteProjectResponse> {
      return transport.del(
        `/projects/${encodeURIComponent(id)}`,
        DeleteProjectResponseSchema,
        signal,
      );
    },

    getProjectState(projectId: ProjectId, signal?: AbortSignal): Promise<ProjectState> {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/state`,
        ProjectStateSchema,
        signal,
      );
    },

    getProjectHistory(
      projectId: ProjectId,
      { tickets }: ProjectHistoryCursor,
      signal?: AbortSignal,
    ): Promise<ProjectHistoryPage> {
      const query = buildQuery({ tickets });
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/history${query}`,
        ProjectHistoryPageSchema,
        signal,
      );
    },

    streamProjectEvents(
      projectId: ProjectId,
      opts?: StreamProjectEventsOptions,
    ): AsyncGenerator<ProjectEventsStreamEvent> {
      const path = `/projects/${encodeURIComponent(projectId)}/events`;
      return transport.stream<ProjectEventsStreamEvent>(
        path,
        {
          signal: opts?.signal,
          isTerminal: ({ type }) => type === "end" || type === "removed",
        },
        (event, data) => {
          switch (event) {
            case "snapshot":
              return {
                type: "snapshot",
                ...parseWithSchema(ProjectSnapshotFrameSchema, data, "project snapshot"),
              };
            case "reset":
              return { type: "end", reason: "failed" };
            case "removed":
              return {
                type: "removed",
                ...parseWithSchema(ProjectStateRemovedEventSchema, data, "project removal"),
              };
            case "end":
              return {
                type: "end",
                ...parseWithSchema(StreamEndEventSchema, data, "project events end"),
              };
            default:
              return undefined;
          }
        },
      );
    },

    streamProjectSummaries(
      opts?: StreamProjectSummariesOptions,
    ): AsyncGenerator<ProjectSummariesStreamEvent> {
      return transport.stream<ProjectSummariesStreamEvent>(
        "/projects/summary/stream",
        { signal: opts?.signal, isTerminal: ({ type }) => type === "end" },
        (event, data) => {
          switch (event) {
            case "snapshot":
              return {
                type: "snapshot",
                ...parseWithSchema(ProjectSummariesSnapshotEventSchema, data, "project summaries"),
              };
            case "summary":
              return {
                type: "summary",
                ...parseWithSchema(ProjectSummaryUpdateEventSchema, data, "project summary"),
              };
            case "updated":
              return {
                type: "updated",
                ...parseWithSchema(ProjectSettingsUpdatedEventSchema, data, "project update"),
              };
            case "removed":
              return {
                type: "removed",
                ...parseWithSchema(ProjectSummaryRemovedEventSchema, data, "project removal"),
              };
            case "end":
              return {
                type: "end",
                ...parseWithSchema(StreamEndEventSchema, data, "project summaries end"),
              };
            default:
              return undefined;
          }
        },
      );
    },

    getProjectUsage(id: ProjectId, signal?: AbortSignal): Promise<ProjectUsageResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(id)}/usage`,
        ProjectUsageResponseSchema,
        signal,
      );
    },

    getProjectTicketUsage(
      id: ProjectId,
      signal?: AbortSignal,
    ): Promise<ProjectTicketUsageResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(id)}/usage/tickets`,
        ProjectTicketUsageResponseSchema,
        signal,
      );
    },

    listProjectFiles(
      projectId: ProjectId,
      opts?: ListProjectFilesOptions,
    ): Promise<ListProjectFilesResponse> {
      const query = buildQuery({ q: opts?.q, limit: opts?.limit, workspace: opts?.workspace });
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/files${query}`,
        ListProjectFilesResponseSchema,
        opts?.signal,
      );
    },

    resolveProjectFile(
      projectId: ProjectId,
      ref: ResolveProjectFileQuery,
      signal?: AbortSignal,
    ): Promise<ResolveProjectFileResponse> {
      const query = buildQuery({
        path: ref.path,
        workspace: ref.workspace,
        routerEntryId: ref.routerEntryId,
        routerGeneration: ref.routerGeneration,
        diff: ref.diff,
      });
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/files/resolve${query}`,
        ResolveProjectFileResponseSchema,
        signal,
      );
    },

    listProjectFileTree(
      projectId: ProjectId,
      opts?: ListProjectFileTreeOptions,
    ): Promise<ProjectFileTreeResponse> {
      const query = buildQuery({ workspace: opts?.workspace, refresh: opts?.refresh });
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/files/tree${query}`,
        ProjectFileTreeResponseSchema,
        opts?.signal,
      );
    },

    listProjectDirectory(
      projectId: ProjectId,
      {
        workspace,
        binding,
        path,
        cursor,
        signal,
      }: ProjectDirectoryQuery & { readonly signal?: AbortSignal },
    ): Promise<ProjectDirectoryResponse> {
      const query = buildQuery({ workspace, binding, path, cursor });
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/files/directory${query}`,
        ProjectDirectoryResponseSchema,
        signal,
      );
    },

    writeWorkspaceFile(
      projectId: ProjectId,
      file: { readonly workspace: WorkspaceKey; readonly path: string },
      content: string,
      opts: {
        readonly binding: number;
        readonly expectedMtime: number;
        readonly expectedSha256: string;
        readonly signal?: AbortSignal;
      },
    ): Promise<WriteWorkspaceFileResponse> {
      const query = buildQuery({
        workspace: file.workspace,
        relPath: file.path,
        binding: opts.binding,
        expectedMtime: opts.expectedMtime,
        expectedSha256: opts.expectedSha256,
      });
      return transport.putText(
        `/projects/${encodeURIComponent(projectId)}/files/raw${query}`,
        WriteWorkspaceFileResponseSchema,
        content,
        opts.signal,
      );
    },

    openWorkspaceFile(
      projectId: ProjectId,
      file: { readonly workspace: WorkspaceKey; readonly path: string },
      action: OpenWorkspaceFileRequest["action"],
    ): Promise<OkResponse> {
      const request: OpenWorkspaceFileRequest = {
        workspace: file.workspace,
        relPath: file.path,
        action,
      };
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/files/open`,
        OkResponseSchema,
        request,
      );
    },

    getProjectGitStatus(
      projectId: ProjectId,
      signal?: AbortSignal,
    ): Promise<ProjectGitStatusResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/files/git-status`,
        ProjectGitStatusResponseSchema,
        signal,
      );
    },

    getWorkspaceGitDiff(
      projectId: ProjectId,
      file: { readonly workspace: WorkspaceKey; readonly relPath: string },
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
