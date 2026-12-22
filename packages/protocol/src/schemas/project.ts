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
  union,
  unsafe,
} from "@earendil-works/pi-schema";
import { ENV_VAR_NAME_PATTERN } from "../context-budget.ts";
import {
  ModelChoiceSchema,
  ProjectId,
  QuestionId,
  RouterActivitySchema,
  RunFailureSummarySchema,
  TicketId,
  ToolsSettingsSchema,
  UsageStateSchema,
} from "./common.ts";
import { TicketSummarySchema } from "./events.ts";
import { ProjectHistoryCursorSchema } from "./queries.ts";
import { RouterQuestionSchema } from "./question.ts";

export const ProjectEnvSchema = unsafe<Record<string, string>>({
  ...map(str()),
  propertyNames: str({ pattern: ENV_VAR_NAME_PATTERN }),
});
export type ProjectEnv = Static<typeof ProjectEnvSchema>;

export const PROJECT_FIELDS = {
  title: str({ minLength: 1 }),
  workspaces: arr(str({ pattern: "\\S" }), { minItems: 1 }),
  sharedInstructions: opt(str()),
  tools: opt(ToolsSettingsSchema),
  routerInstructions: opt(str()),
};

const PROJECT_SUMMARY_PROPERTIES = {
  id: ProjectId.schema,
  ...PROJECT_FIELDS,
  createdAt: num({ minimum: 0 }),
  updatedAt: num({ minimum: 0 }),
};
const ProjectSummarySchema = obj(PROJECT_SUMMARY_PROPERTIES);
export type ProjectSummary = Static<typeof ProjectSummarySchema>;

const ProjectDetailSchema = obj({
  ...PROJECT_SUMMARY_PROPERTIES,
  env: opt(ProjectEnvSchema),
});
export type ProjectDetail = Static<typeof ProjectDetailSchema>;

export const CreateProjectRequestSchema = obj({
  ...PROJECT_FIELDS,
  title: opt(PROJECT_FIELDS.title),
  env: opt(ProjectEnvSchema),
});
export type CreateProjectRequest = Static<typeof CreateProjectRequestSchema>;

export const CreateProjectResponseSchema = obj({ project: ProjectSummarySchema });
export type CreateProjectResponse = Static<typeof CreateProjectResponseSchema>;

export const ListProjectsResponseSchema = obj({ projects: arr(ProjectSummarySchema) });
export type ListProjectsResponse = Static<typeof ListProjectsResponseSchema>;

export const GetProjectResponseSchema = obj({ project: ProjectDetailSchema });
export type GetProjectResponse = Static<typeof GetProjectResponseSchema>;

export const UpdateProjectRequestSchema = obj({
  title: opt(PROJECT_FIELDS.title),
  workspaces: opt(PROJECT_FIELDS.workspaces),
  sharedInstructions: opt(nullable(str())),
  tools: opt(nullable(ToolsSettingsSchema)),
  env: opt(nullable(ProjectEnvSchema)),
  routerInstructions: opt(nullable(str())),
  merge: opt(bool()),
});
export type UpdateProjectRequest = Static<typeof UpdateProjectRequestSchema>;

export const DeleteProjectResponseSchema = obj({ ok: lit(true), id: ProjectId.schema });
export type DeleteProjectResponse = Static<typeof DeleteProjectResponseSchema>;

const RouterSummarySchema = obj({
  activity: RouterActivitySchema,
  model: opt(ModelChoiceSchema),
  runFailure: opt(RunFailureSummarySchema),
  lastReplyAt: opt(num()),
  lastReply: opt(str()),
});
export type RouterSummary = Static<typeof RouterSummarySchema>;

const ticketPage = {
  tickets: arr(TicketSummarySchema),
  history: opt(ProjectHistoryCursorSchema),
};
export const ProjectHistoryPageSchema = obj(ticketPage);
export type ProjectHistoryPage = Static<typeof ProjectHistoryPageSchema>;

const ProjectCountsSchema = obj({
  totalTickets: int({ minimum: 0 }),
  openTickets: int({ minimum: 0 }),
  runningTickets: int({ minimum: 0 }),
  stuckTickets: int({ minimum: 0 }),
  pendingQuestions: int({ minimum: 0 }),
  totalQuestions: int({ minimum: 0 }),
});
export type ProjectCounts = Static<typeof ProjectCountsSchema>;

export const ProjectStateSchema = obj({
  projectId: ProjectId.schema,
  seq: int({ minimum: 0 }),
  router: RouterSummarySchema,
  counts: ProjectCountsSchema,
  ...ticketPage,
  questions: arr(RouterQuestionSchema),
});
export type ProjectState = Static<typeof ProjectStateSchema>;

export const ProjectSnapshotFrameSchema = obj({
  seq: int({ minimum: 0 }),
  state: ProjectStateSchema,
});

export const ProjectChangeSchema = obj({
  previousSeq: int({ minimum: 0 }),
  counts: opt(ProjectCountsSchema),
  seq: int({ minimum: 1 }),
  tickets: arr(TicketSummarySchema),
  removedTicketIds: arr(TicketId.schema),
  questions: arr(RouterQuestionSchema),
  timelines: arr(TicketId.schema),
  results: arr(TicketId.schema),
  routerTasks: bool(),
  router: opt(RouterSummarySchema),
});
export type ProjectChange = Static<typeof ProjectChangeSchema>;

export const ProjectStateRemovedEventSchema = obj({
  projectId: ProjectId.schema,
});

export const ProjectActivitySummarySchema = obj({
  projectId: ProjectId.schema,
  routerActivity: RouterActivitySchema,
  runningTicketCount: int({ minimum: 0 }),
  stuckTicketCount: int({ minimum: 0 }),
  pendingQuestionCount: int({ minimum: 0 }),
  latestQuestion: opt(obj({ id: QuestionId.schema, text: str() })),
  lastRouterReplyAt: opt(num()),
  lastRouterReply: opt(str()),
});
export type ProjectActivitySummary = Static<typeof ProjectActivitySummarySchema>;

export const ProjectSummariesSnapshotEventSchema = obj({
  summaries: map(ProjectActivitySummarySchema),
});

export const ProjectSummaryUpdateEventSchema = obj({
  projectId: ProjectId.schema,
  summary: ProjectActivitySummarySchema,
});

export const ProjectSummaryRemovedEventSchema = obj({
  projectId: ProjectId.schema,
});

const DailyUsageBucketSchema = obj({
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
const ProjectUsageRolesSchema = obj({
  router: UsageRoleTotalsSchema,
  worker: UsageRoleTotalsSchema,
  compaction: UsageRoleTotalsSchema,
});
export type ProjectUsageRoles = Static<typeof ProjectUsageRolesSchema>;

export const ProjectUsageResponseSchema = obj({
  projectId: ProjectId.schema,
  usage: UsageStateSchema,
  byRole: ProjectUsageRolesSchema,
  daily: arr(DailyUsageBucketSchema),
});
export type ProjectUsageResponse = Static<typeof ProjectUsageResponseSchema>;

const TicketUsageSchema = obj({
  input: num({ minimum: 0 }),
  output: num({ minimum: 0 }),
  cacheRead: num({ minimum: 0 }),
  cacheWrite: num({ minimum: 0 }),
  totalTokens: num({ minimum: 0 }),
  cost: num({ minimum: 0 }),
});
export type TicketUsage = Static<typeof TicketUsageSchema>;

export const ProjectTicketUsageResponseSchema = obj({
  projectId: ProjectId.schema,
  tickets: map(TicketUsageSchema),
});
export type ProjectTicketUsageResponse = Static<typeof ProjectTicketUsageResponseSchema>;

const WorkspaceFileSchema = obj({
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

export const OpenWorkspaceFileRequestSchema = obj({
  workspace: int({ minimum: 0 }),
  relPath: str({ minLength: 1 }),
  action: oneOf(["open", "reveal"]),
});
export type OpenWorkspaceFileRequest = Static<typeof OpenWorkspaceFileRequestSchema>;

export const ListProjectFilesResponseSchema = obj({
  files: arr(WorkspaceFileSchema),
});
export type ListProjectFilesResponse = Static<typeof ListProjectFilesResponseSchema>;

export const ResolveProjectFileResponseSchema = union([
  obj({ file: WorkspaceFileSchema }),
  obj({ directory: obj({ workspace: int({ minimum: 0 }), path: str({ minLength: 1 }) }) }),
]);
export type ResolveProjectFileResponse = Static<typeof ResolveProjectFileResponseSchema>;

const WorkspaceTreeSnapshotSchema = obj({
  workspace: int({ minimum: 0 }),
  rootName: str({ minLength: 1 }),
  paths: arr(str({ minLength: 1 })),
  truncated: bool(),
  total: int({ minimum: 0 }),
  hidden: arr(str({ minLength: 1 })),
});
export type WorkspaceTreeSnapshot = Static<typeof WorkspaceTreeSnapshotSchema>;

export const ProjectFileTreeResponseSchema = obj({
  workspaces: arr(WorkspaceTreeSnapshotSchema),
});
export type ProjectFileTreeResponse = Static<typeof ProjectFileTreeResponseSchema>;

const GitFileStatusCodeSchema = oneOf(["M", "A", "D", "R", "U"]);
export type GitFileStatusCode = Static<typeof GitFileStatusCodeSchema>;

const WorkspaceGitEntrySchema = obj({
  relPath: str({ minLength: 1 }),
  prevRelPath: opt(str({ minLength: 1 })),
  status: GitFileStatusCodeSchema,
  additions: opt(int({ minimum: 0 })),
  deletions: opt(int({ minimum: 0 })),
});
export type WorkspaceGitEntry = Static<typeof WorkspaceGitEntrySchema>;

const WorkspaceGitStatusSchema = obj({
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
