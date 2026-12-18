import { type ProjectId, type StreamEndEvent, StreamEndEventSchema } from "../schemas/common.ts";
import { type EventsResetFrame, EventsResetFrameSchema } from "../schemas/events.ts";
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
  type ProjectActivitySummary,
  type ProjectChange,
  ProjectChangeSchema,
  type ProjectDailyUsageResponse,
  ProjectDailyUsageResponseSchema,
  type ProjectFileTreeResponse,
  ProjectFileTreeResponseSchema,
  type ProjectGitStatusResponse,
  ProjectGitStatusResponseSchema,
  type ProjectHistoryPage,
  ProjectHistoryPageSchema,
  type ProjectMemoryResponse,
  ProjectMemoryResponseSchema,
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
  type PutProjectMemoryRequest,
  type ResolveProjectFileResponse,
  ResolveProjectFileResponseSchema,
  type UpdateProjectRequest,
  type WorkspaceFile,
  type WorkspaceGitDiffResponse,
  WorkspaceGitDiffResponseSchema,
  type WriteWorkspaceFileResponse,
  WriteWorkspaceFileResponseSchema,
} from "../schemas/project.ts";
import type { ProjectHistoryCursors, ResolveProjectFileQuery } from "../schemas/queries.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

export type ProjectEventsStreamEvent =
  | { readonly type: "snapshot"; readonly seq: number; readonly state: ProjectState }
  | { readonly type: "change"; readonly change: ProjectChange }
  | { readonly type: "reset"; readonly reason: EventsResetFrame["reason"] }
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

type StreamProjectEventsOptions = {
  readonly signal?: AbortSignal;
};
type StreamProjectSummariesOptions = { readonly signal?: AbortSignal };

type ListProjectFilesOptions = {
  readonly q?: string;
  readonly workspace?: number;
  readonly limit?: number;
  readonly signal?: AbortSignal;
};

type ListProjectFileTreeOptions = {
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
      cursors: ProjectHistoryCursors,
      signal?: AbortSignal,
    ): Promise<ProjectHistoryPage> {
      const query = buildQuery({
        tickets: cursors.tickets,
        questions: cursors.questions,
        today: cursors.today,
      });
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
      return transport.streamDecodedSse<ProjectEventsStreamEvent>(
        path,
        {
          signal: opts?.signal,
          isTerminal: (event) =>
            event.type === "end" || event.type === "removed" || event.type === "reset",
        },
        (sse) => {
          if (sse.event === "change") {
            const change = transport.decodeSseEvent(sse, ProjectChangeSchema, "project change");
            return { type: "change", change };
          }
          if (sse.event === "snapshot") {
            const frame = transport.decodeSseEvent(
              sse,
              ProjectSnapshotFrameSchema,
              "project snapshot SSE payload",
            );
            return { type: "snapshot", seq: frame.seq, state: frame.state };
          }
          if (sse.event === "reset") {
            const frame = transport.decodeSseEvent(
              sse,
              EventsResetFrameSchema,
              "project reset SSE payload",
            );
            return { type: "reset", reason: frame.reason };
          }
          if (sse.event === "removed") {
            const parsed = transport.decodeSseEvent(
              sse,
              ProjectStateRemovedEventSchema,
              "project removed SSE payload",
            );
            return { type: "removed", projectId: parsed.projectId };
          }
          if (sse.event === "end") {
            const end = transport.decodeSseEvent(
              sse,
              StreamEndEventSchema,
              "project events end SSE payload",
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

    getProjectMemory(id: ProjectId, signal?: AbortSignal): Promise<ProjectMemoryResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(id)}/memory`,
        ProjectMemoryResponseSchema,
        signal,
      );
    },

    putProjectMemory(
      id: ProjectId,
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

    getProjectDailyUsage(id: ProjectId, signal?: AbortSignal): Promise<ProjectDailyUsageResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(id)}/usage/daily`,
        ProjectDailyUsageResponseSchema,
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

    writeWorkspaceFile(
      projectId: ProjectId,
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
