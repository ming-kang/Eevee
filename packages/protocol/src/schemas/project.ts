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
  unknown,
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
import { TicketSummarySchema } from "./events.ts";
import { InboxItemSchema } from "./inbox.ts";
import { TodaySummarySchema } from "./today.ts";
import {
  MemoryCallStatusSchema,
  MemorySearchMatchOffsetSchema,
  type MemorySearchOrder,
  MemorySearchOrderSchema,
} from "./tool-details.ts";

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

export const MemoryLeafKindSchema = oneOf(["user", "assistant", "tool"]);
export type MemoryLeafKind = Static<typeof MemoryLeafKindSchema>;

export const MemoryTurnCallSchema = obj({
  tool: str({ minLength: 1 }),
  args: map(unknown()),
  status: MemoryCallStatusSchema,
  output: opt(str()),
  details: opt(unknown()),
});
export type MemoryTurnCall = Static<typeof MemoryTurnCallSchema>;

export const MemoryForestNodeSchema = obj({
  fromEntryId: opt(str()),
  toEntryId: opt(str()),
  extractorVersion: opt(int({ minimum: 1 })),
  id: int({ minimum: 0 }),
  n: int({ minimum: 1 }),
  label: str({ minLength: 1 }),
  text: str(),
  summarized: bool(),
  leafKind: opt(MemoryLeafKindSchema),
  at: opt(num()),
  fullText: opt(str()),
  calls: opt(arr(MemoryTurnCallSchema)),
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
  matches: arr(MemorySearchMatchOffsetSchema),
});
export type MemorySearchHit = Static<typeof MemorySearchHitSchema>;

export type MemorySearchQueryOptions = {
  readonly order?: MemorySearchOrder;
  readonly before?: number;
  readonly snapshot?: number;
  readonly offset?: number;
  readonly limit?: number;
  readonly kind?: MemoryLeafKind;
  readonly tool?: string;
  readonly since?: string | number;
  readonly until?: string | number;
  readonly match?: "all" | "any";
};

export const MemorySearchResponseSchema = obj({
  projectId: ProjectIdSchema,
  query: str(),
  order: MemorySearchOrderSchema,
  hits: arr(MemorySearchHitSchema),
  more: opt(lit(true)),
  snapshot: opt(int({ minimum: 0 })),
  nextOffset: opt(int({ minimum: 1 })),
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
  viewTokens: opt(int({ minimum: 0 })),
  recent: arr(MemoryForestNodeSchema),
  recentOmitted: opt(int({ minimum: 1 })),
  roots: arr(MemoryForestNodeSchema),
});
export type MemoryForestResponse = Static<typeof MemoryForestResponseSchema>;

export const MemoryPulseSchema = obj({
  leafCount: int({ minimum: 0 }),
  nodeCount: int({ minimum: 0 }),
  pendingLeaves: int({ minimum: 0 }),
  pendingMerges: int({ minimum: 0 }),
  viewId: opt(int({ minimum: 0 })),
  inFlight: int({ minimum: 0 }),
  retrying: int({ minimum: 0 }),
  failing: bool(),
});
export type MemoryPulse = Static<typeof MemoryPulseSchema>;

export const ProjectMemoryFrameSchema = obj({ memory: MemoryPulseSchema });
export type ProjectMemoryFrame = Static<typeof ProjectMemoryFrameSchema>;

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
