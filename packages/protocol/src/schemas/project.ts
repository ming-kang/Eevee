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
  ProjectIdSchema,
  RouterActivitySchema,
  RunFailureSummarySchema,
  ToolsSettingsSchema,
  UsageMetricsSchema,
  UsageStateSchema,
} from "./common.ts";
import { InboxItemSchema } from "./inbox.ts";
import { NoteSchema } from "./note.ts";
import { TicketSchema } from "./ticket.ts";
import { WorkerSchema } from "./worker.ts";

export * from "./conversation.ts";

export const ProjectEnvSchema = unsafe<Record<string, string>>({
  ...map(str()),
  propertyNames: str({ pattern: ENV_VAR_NAME_PATTERN }),
});
export type ProjectEnv = Static<typeof ProjectEnvSchema>;

export const ProjectSummarySchema = obj({
  id: ProjectIdSchema,
  title: str({ minLength: 1 }),
  workspaces: arr(str({ minLength: 1 }), { minItems: 1 }),
  memory: opt(str()),
  tools: opt(ToolsSettingsSchema),
  env: opt(ProjectEnvSchema),
  instructions: opt(str()),
  createdAt: num({ minimum: 0 }),
  updatedAt: num({ minimum: 0 }),
});
export type ProjectSummary = Static<typeof ProjectSummarySchema>;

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

export const GetProjectResponseSchema = obj({ project: ProjectSummarySchema });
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
  version: int({ minimum: 0 }),
  router: RouterSummarySchema,
  notes: arr(NoteSchema),
  tickets: arr(TicketSchema),
  workers: arr(WorkerSchema),
  inbox: arr(InboxItemSchema),
  quiescent: opt(bool()),
});
export type ProjectState = Static<typeof ProjectStateSchema>;

export const ProjectStateRemovedEventSchema = obj({
  projectId: ProjectIdSchema,
});
export type ProjectStateRemovedEvent = Static<typeof ProjectStateRemovedEventSchema>;

export const ProjectActivitySummarySchema = obj({
  projectId: ProjectIdSchema,
  routerActivity: RouterActivitySchema,
  runningWorkerCount: int({ minimum: 0 }),
  pendingInboxCount: int({ minimum: 0 }),
  failedCount: int({ minimum: 0 }),
  quiescent: opt(bool()),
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

export const MemoryLeafKindSchema = oneOf(["user", "assistant", "tool"]);
export type MemoryLeafKind = Static<typeof MemoryLeafKindSchema>;

export const MemoryForestNodeSchema = obj({
  id: int({ minimum: 0 }),
  n: int({ minimum: 1 }),
  label: str({ minLength: 1 }),
  text: str(),
  summarized: bool(),
  leafKind: opt(MemoryLeafKindSchema),
  at: opt(num()),
  fullText: opt(str()),
  startAt: opt(num()),
  endAt: opt(num()),
});
export type MemoryForestNode = Static<typeof MemoryForestNodeSchema>;

export const MemoryForestBudgetSchema = obj({
  targetTokens: int({ minimum: 1 }),
  effectiveTokens: int({ minimum: 1 }),
  contextWindow: opt(int({ minimum: 1 })),
  memoryViewRatio: num({ minimum: 0, maximum: 1 }),
  viewMinTokens: int({ minimum: 0 }),
  viewMaxTokens: int({ minimum: 0 }),
  headroomTokens: int({ minimum: 0 }),
});
export type MemoryForestBudget = Static<typeof MemoryForestBudgetSchema>;

export const MemoryDreamerStatusSchema = obj({
  active: bool(),
  modelKey: opt(str()),
  inFlight: int({ minimum: 0 }),
  queuedLeaves: int({ minimum: 0 }),
  queuedMerges: int({ minimum: 0 }),
  retrying: int({ minimum: 0 }),
  failing: bool(),
  reason: opt(str()),
  lastError: opt(str()),
});
export type MemoryDreamerStatus = Static<typeof MemoryDreamerStatusSchema>;

export const MemorySearchHitSchema = obj({
  id: int({ minimum: 0 }),
  kind: MemoryLeafKindSchema,
  at: num(),
  snippet: str(),
});
export type MemorySearchHit = Static<typeof MemorySearchHitSchema>;

export type MemorySearchQueryOptions = {
  readonly before?: number;
  readonly limit?: number;
  readonly kind?: MemoryLeafKind;
  readonly since?: string | number;
  readonly until?: string | number;
  readonly match?: "all" | "any";
};

export const MemorySearchResponseSchema = obj({
  projectId: ProjectIdSchema,
  query: str(),
  hits: arr(MemorySearchHitSchema),
  more: opt(lit(true)),
  nextBefore: opt(int({ minimum: 1 })),
});
export type MemorySearchResponse = Static<typeof MemorySearchResponseSchema>;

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
  dreamer: UsageRoleTotalsSchema,
  compaction: UsageRoleTotalsSchema,
});
export type ProjectUsageRoles = Static<typeof ProjectUsageRolesSchema>;

export const ProjectUsageResponseSchema = obj({
  projectId: ProjectIdSchema,
  usage: UsageStateSchema,
  byRole: opt(ProjectUsageRolesSchema),
  daily: opt(arr(DailyUsageBucketSchema)),
});
export type ProjectUsageResponse = Static<typeof ProjectUsageResponseSchema>;

export const ProjectDailyUsageResponseSchema = obj({
  projectId: ProjectIdSchema,
  daily: arr(DailyUsageBucketSchema),
});
export type ProjectDailyUsageResponse = Static<typeof ProjectDailyUsageResponseSchema>;

export const MemoryForestResponseSchema = obj({
  projectId: ProjectIdSchema,
  leafCount: int({ minimum: 0 }),
  nodeCount: int({ minimum: 0 }),
  pendingLeaves: int({ minimum: 0 }),
  pendingMerges: int({ minimum: 0 }),
  dreamer: MemoryDreamerStatusSchema,
  budget: MemoryForestBudgetSchema,
  usage: map(UsageMetricsSchema),
  activeView: arr(MemoryForestNodeSchema),
  roots: arr(MemoryForestNodeSchema),
});
export type MemoryForestResponse = Static<typeof MemoryForestResponseSchema>;

export const MemorySpanZoomResponseSchema = obj({
  span: MemoryForestNodeSchema,
  children: opt(arr(MemoryForestNodeSchema)),
});
export type MemorySpanZoomResponse = Static<typeof MemorySpanZoomResponseSchema>;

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

export const WorkspaceTreeFolderSchema = obj({
  kind: lit("folder"),
  workspace: int({ minimum: 0 }),
  path: str({ minLength: 1 }),
  name: str({ minLength: 1 }),
  ignored: opt(bool()),
});
export type WorkspaceTreeFolder = Static<typeof WorkspaceTreeFolderSchema>;

export const WorkspaceTreeFileSchema = obj({
  kind: lit("file"),
  workspace: int({ minimum: 0 }),
  path: str({ minLength: 1 }),
  name: str({ minLength: 1 }),
  dir: str(),
  label: str({ minLength: 1 }),
  mimeType: str({ minLength: 1 }),
  size: int({ minimum: 0 }),
  ignored: opt(bool()),
});
export type WorkspaceTreeFile = Static<typeof WorkspaceTreeFileSchema>;

export const WorkspaceTreeEntrySchema = union([WorkspaceTreeFolderSchema, WorkspaceTreeFileSchema]);
export type WorkspaceTreeEntry = Static<typeof WorkspaceTreeEntrySchema>;

export const ProjectFileTreeResponseSchema = obj({
  workspace: int({ minimum: 0 }),
  dir: str(),
  entries: arr(WorkspaceTreeEntrySchema),
  truncated: bool(),
  total: int({ minimum: 0 }),
});
export type ProjectFileTreeResponse = Static<typeof ProjectFileTreeResponseSchema>;

export const GitFileStatusCodeSchema = oneOf(["M", "A", "D", "R", "U"]);
export type GitFileStatusCode = Static<typeof GitFileStatusCodeSchema>;

export const WorkspaceGitEntrySchema = obj({
  relPath: str({ minLength: 1 }),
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
  status: opt(GitFileStatusCodeSchema),
  diff: str(),
  binary: bool(),
  truncated: bool(),
});
export type WorkspaceGitDiffResponse = Static<typeof WorkspaceGitDiffResponseSchema>;
