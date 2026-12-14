import {
  arr,
  bool,
  int,
  lit,
  map,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
  unsafe,
} from "@earendil-works/pi-schema";
import { ENV_VAR_NAME_PATTERN } from "../context-budget.ts";
import {
  ModelChoiceSchema,
  ProjectIdSchema,
  RouterActivitySchema,
  RunFailureSummarySchema,
  ToolsSettingsSchema,
  UsageStateSchema,
} from "./common.ts";
import { TicketSummarySchema } from "./events.ts";
import { InboxItemSchema } from "./inbox.ts";
import { TodaySummarySchema } from "./today.ts";

export * from "./conversation.ts";

export const ProjectEnvSchema = unsafe<Record<string, string>>({
  ...map(str()),
  propertyNames: str({ pattern: ENV_VAR_NAME_PATTERN }),
});
export type ProjectEnv = Static<typeof ProjectEnvSchema>;

const PROJECT_SUMMARY_PROPERTIES = {
  id: ProjectIdSchema,
  title: str({ minLength: 1 }),
  workspaces: arr(str({ minLength: 1 }), { minItems: 1 }),
  memory: opt(str()),
  tools: opt(ToolsSettingsSchema),
  instructions: opt(str()),
  createdAt: num({ minimum: 0 }),
  updatedAt: num({ minimum: 0 }),
};
export const ProjectSummarySchema = obj(PROJECT_SUMMARY_PROPERTIES);
export type ProjectSummary = Static<typeof ProjectSummarySchema>;

export const ProjectDetailSchema = obj({
  ...PROJECT_SUMMARY_PROPERTIES,
  env: opt(ProjectEnvSchema),
});
export type ProjectDetail = Static<typeof ProjectDetailSchema>;

export const CreateProjectRequestSchema = obj({
  title: opt(str({ minLength: 1 })),
  workspaces: arr(str({ minLength: 1 }), { minItems: 1 }),
  memory: opt(str()),
  tools: opt(ToolsSettingsSchema),
  env: opt(ProjectEnvSchema),
  instructions: opt(str()),
});
export type CreateProjectRequest = Static<typeof CreateProjectRequestSchema>;

export const CreateProjectResponseSchema = obj({ project: ProjectSummarySchema });
export type CreateProjectResponse = Static<typeof CreateProjectResponseSchema>;

export const ListProjectsResponseSchema = obj({ projects: arr(ProjectSummarySchema) });
export type ListProjectsResponse = Static<typeof ListProjectsResponseSchema>;

export const GetProjectResponseSchema = obj({ project: ProjectDetailSchema });
export type GetProjectResponse = Static<typeof GetProjectResponseSchema>;

export const UpdateProjectRequestSchema = obj({
  title: opt(str({ minLength: 1 })),
  workspaces: opt(arr(str({ minLength: 1 }), { minItems: 1 })),
  memory: opt(nullable(str())),
  tools: opt(nullable(ToolsSettingsSchema)),
  env: opt(nullable(ProjectEnvSchema)),
  instructions: opt(nullable(str())),
  merge: opt(bool()),
});
export type UpdateProjectRequest = Static<typeof UpdateProjectRequestSchema>;

export const DeleteProjectResponseSchema = obj({ ok: lit(true), id: ProjectIdSchema });
export type DeleteProjectResponse = Static<typeof DeleteProjectResponseSchema>;

export const RouterSummarySchema = obj({
  activity: RouterActivitySchema,
  model: opt(ModelChoiceSchema),
  runFailure: opt(RunFailureSummarySchema),
});
export type RouterSummary = Static<typeof RouterSummarySchema>;

export const ProjectStateSchema = obj({
  projectId: ProjectIdSchema,
  seq: int({ minimum: 0 }),
  router: RouterSummarySchema,
  today: arr(TodaySummarySchema),
  tickets: arr(TicketSummarySchema),
  inbox: arr(InboxItemSchema),
});
export type ProjectState = Static<typeof ProjectStateSchema>;

export const ProjectSnapshotFrameSchema = obj({
  seq: int({ minimum: 0 }),
  state: ProjectStateSchema,
});
export type ProjectSnapshotFrame = Static<typeof ProjectSnapshotFrameSchema>;

export const ProjectLiveFrameSchema = obj({ router: RouterSummarySchema });
export type ProjectLiveFrame = Static<typeof ProjectLiveFrameSchema>;

export const ProjectStateRemovedEventSchema = obj({
  projectId: ProjectIdSchema,
});
export type ProjectStateRemovedEvent = Static<typeof ProjectStateRemovedEventSchema>;

export const ProjectActivitySummarySchema = obj({
  projectId: ProjectIdSchema,
  routerActivity: RouterActivitySchema,
  runningTicketCount: int({ minimum: 0 }),
  pendingInboxCount: int({ minimum: 0 }),
  failedCount: int({ minimum: 0 }),
});
export type ProjectActivitySummary = Static<typeof ProjectActivitySummarySchema>;

export const ProjectSummariesSnapshotEventSchema = obj({
  summaries: map(ProjectActivitySummarySchema),
});
export type ProjectSummariesSnapshotEvent = Static<typeof ProjectSummariesSnapshotEventSchema>;

export const ProjectSummaryUpdateEventSchema = obj({
  projectId: ProjectIdSchema,
  summary: ProjectActivitySummarySchema,
});
export type ProjectSummaryUpdateEvent = Static<typeof ProjectSummaryUpdateEventSchema>;

export const ProjectSummaryRemovedEventSchema = obj({
  projectId: ProjectIdSchema,
});
export type ProjectSummaryRemovedEvent = Static<typeof ProjectSummaryRemovedEventSchema>;

export const ProjectMemoryResponseSchema = obj({
  projectId: ProjectIdSchema,
  memory: nullable(str()),
});
export type ProjectMemoryResponse = Static<typeof ProjectMemoryResponseSchema>;

export const PutProjectMemoryRequestSchema = obj({ memory: nullable(str()) });
export type PutProjectMemoryRequest = Static<typeof PutProjectMemoryRequestSchema>;

export const DailyUsageBucketSchema = obj({
  date: str({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
  input: num({ minimum: 0 }),
  output: num({ minimum: 0 }),
  cacheRead: num({ minimum: 0 }),
  cacheWrite: num({ minimum: 0 }),
  totalTokens: num({ minimum: 0 }),
  cost: num({ minimum: 0 }),
  turns: int({ minimum: 0 }),
});
export type DailyUsageBucket = Static<typeof DailyUsageBucketSchema>;

const UsageRoleTotalsSchema = obj({ totalTokens: num({ minimum: 0 }), cost: num({ minimum: 0 }) });
export const ProjectUsageRolesSchema = obj({
  router: UsageRoleTotalsSchema,
  worker: UsageRoleTotalsSchema,
  compaction: UsageRoleTotalsSchema,
  dreamer: UsageRoleTotalsSchema,
});
export type ProjectUsageRoles = Static<typeof ProjectUsageRolesSchema>;

export const ProjectUsageResponseSchema = obj({
  projectId: ProjectIdSchema,
  usage: UsageStateSchema,
  byRole: opt(ProjectUsageRolesSchema),
  daily: opt(arr(DailyUsageBucketSchema)),
});
export type ProjectUsageResponse = Static<typeof ProjectUsageResponseSchema>;

export const TicketUsageSchema = obj({
  input: num({ minimum: 0 }),
  output: num({ minimum: 0 }),
  cacheRead: num({ minimum: 0 }),
  cacheWrite: num({ minimum: 0 }),
  totalTokens: num({ minimum: 0 }),
  cost: num({ minimum: 0 }),
});
export type TicketUsage = Static<typeof TicketUsageSchema>;

export const ProjectTicketUsageResponseSchema = obj({
  projectId: ProjectIdSchema,
  tickets: map(TicketUsageSchema),
});
export type ProjectTicketUsageResponse = Static<typeof ProjectTicketUsageResponseSchema>;

export const ProjectDailyUsageResponseSchema = obj({
  projectId: ProjectIdSchema,
  daily: arr(DailyUsageBucketSchema),
});
export type ProjectDailyUsageResponse = Static<typeof ProjectDailyUsageResponseSchema>;

export const WorkspaceFileSchema = obj({
  workspace: int({ minimum: 0 }),
  path: str({ minLength: 1 }),
  name: str({ minLength: 1 }),
  dir: str(),
  label: str({ minLength: 1 }),
  mimeType: str({ minLength: 1 }),
  size: int({ minimum: 0 }),
});
export type WorkspaceFile = Static<typeof WorkspaceFileSchema>;

export const MAX_PREVIEW_BYTES = 1024 * 1024;

export const WriteWorkspaceFileResponseSchema = obj({
  size: int({ minimum: 0 }),
  mtimeMs: num(),
});
export type WriteWorkspaceFileResponse = Static<typeof WriteWorkspaceFileResponseSchema>;

export const ListProjectFilesResponseSchema = obj({
  files: arr(WorkspaceFileSchema),
});
export type ListProjectFilesResponse = Static<typeof ListProjectFilesResponseSchema>;

export const WorkspaceTreeSnapshotSchema = obj({
  workspace: int({ minimum: 0 }),
  rootName: str({ minLength: 1 }),
  paths: arr(str({ minLength: 1 })),
  truncated: bool(),
  total: int({ minimum: 0 }),
});
export type WorkspaceTreeSnapshot = Static<typeof WorkspaceTreeSnapshotSchema>;

export const ProjectFileTreeResponseSchema = obj({
  workspaces: arr(WorkspaceTreeSnapshotSchema),
});
export type ProjectFileTreeResponse = Static<typeof ProjectFileTreeResponseSchema>;

export const GitFileStatusCodeSchema = oneOf(["M", "A", "D", "R", "U"]);
export type GitFileStatusCode = Static<typeof GitFileStatusCodeSchema>;

export const WorkspaceGitEntrySchema = obj({
  relPath: str({ minLength: 1 }),
  prevRelPath: opt(str({ minLength: 1 })),
  status: GitFileStatusCodeSchema,
});
export type WorkspaceGitEntry = Static<typeof WorkspaceGitEntrySchema>;

export const WorkspaceGitStatusSchema = obj({
  workspace: int({ minimum: 0 }),
  isGitRepo: bool(),
  entries: arr(WorkspaceGitEntrySchema),
});
export type WorkspaceGitStatus = Static<typeof WorkspaceGitStatusSchema>;

export const ProjectGitStatusResponseSchema = obj({
  workspaces: arr(WorkspaceGitStatusSchema),
});
export type ProjectGitStatusResponse = Static<typeof ProjectGitStatusResponseSchema>;

export const WorkspaceGitDiffResponseSchema = obj({
  workspace: int({ minimum: 0 }),
  relPath: str({ minLength: 1 }),
  prevRelPath: opt(str({ minLength: 1 })),
  status: opt(GitFileStatusCodeSchema),
  diff: str(),
  oldContent: opt(nullable(str())),
  newContent: opt(nullable(str())),
  binary: bool(),
  truncated: bool(),
});
export type WorkspaceGitDiffResponse = Static<typeof WorkspaceGitDiffResponseSchema>;
