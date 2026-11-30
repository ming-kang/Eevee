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
} from "@earendil-works/pi-schema";
import { MAX_MESSAGE_ATTACHMENTS } from "../file-parts.ts";
import {
  BackgroundTaskStatusSchema,
  ModelChoiceSchema,
  ProjectIdSchema,
  QuestionIdSchema,
  SubmissionStatusSchema,
  TaskCancelReasonSchema,
  TaskShellSchema,
  TicketIdSchema,
  TicketStatusSchema,
  TicketTodoItemSchema,
  ToolsSettingsSchema,
  WhenBusySchema,
  WorkerIdSchema,
  WorkerStatusSchema,
} from "./common.ts";

export * from "./conversation.ts";

export const ProjectSummarySchema = obj({
  id: ProjectIdSchema,
  title: str({ minLength: 1 }),
  workspaces: arr(str({ minLength: 1 }), { minItems: 1 }),
  memory: opt(str()),
  tools: opt(ToolsSettingsSchema),
  env: opt(map(str())),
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
  env: opt(map(str())),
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
  env: opt(nullable(map(str()))),
  instructions: opt(nullable(str())),
  merge: opt(bool()),
});
export type UpdateProjectRequest = Static<typeof UpdateProjectRequestSchema>;

export const DeleteProjectResponseSchema = obj({ ok: lit(true), id: ProjectIdSchema });
export type DeleteProjectResponse = Static<typeof DeleteProjectResponseSchema>;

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
  keepRecentRatio: num({ minimum: 0, maximum: 1 }),
  keepRecentTokens: int({ minimum: 0 }),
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
});
export type MemoryDreamerStatus = Static<typeof MemoryDreamerStatusSchema>;

export const MemorySearchHitSchema = obj({
  id: int({ minimum: 0 }),
  kind: MemoryLeafKindSchema,
  at: num(),
  snippet: str(),
});
export type MemorySearchHit = Static<typeof MemorySearchHitSchema>;

export const MemorySearchResponseSchema = obj({
  projectId: ProjectIdSchema,
  query: str(),
  hits: arr(MemorySearchHitSchema),
  nextBefore: opt(int({ minimum: 1 })),
});
export type MemorySearchResponse = Static<typeof MemorySearchResponseSchema>;

export const UsageCostSchema = obj({
  input: num({ minimum: 0 }),
  output: num({ minimum: 0 }),
  cacheRead: num({ minimum: 0 }),
  cacheWrite: num({ minimum: 0 }),
  total: num({ minimum: 0 }),
  totalFromProvider: opt(bool()),
});
export type UsageCostPayload = Static<typeof UsageCostSchema>;

export const UsageMetricsSchema = obj({
  input: num({ minimum: 0 }),
  output: num({ minimum: 0 }),
  cacheRead: num({ minimum: 0 }),
  cacheWrite: num({ minimum: 0 }),
  cacheWrite1h: opt(num({ minimum: 0 })),
  reasoning: opt(num({ minimum: 0 })),
  totalTokens: num({ minimum: 0 }),
  cost: UsageCostSchema,
});
export type UsageMetricsPayload = Static<typeof UsageMetricsSchema>;

export const UsageStateSchema = obj({
  models: map(UsageMetricsSchema),
  tools: map(UsageMetricsSchema),
});
export type UsageStatePayload = Static<typeof UsageStateSchema>;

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

export const ProjectUsageResponseSchema = obj({
  projectId: ProjectIdSchema,
  usage: UsageStateSchema,
  daily: opt(arr(DailyUsageBucketSchema)),
});
export type ProjectUsageResponse = Static<typeof ProjectUsageResponseSchema>;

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
  span: opt(MemoryForestNodeSchema),
  children: opt(arr(MemoryForestNodeSchema)),
});
export type MemoryForestResponse = Static<typeof MemoryForestResponseSchema>;

export const InlineMessageAttachmentSchema = obj({
  kind: lit("inline"),
  name: opt(str({ minLength: 1 })),
  mimeType: str({ minLength: 1 }),
  data: str({ minLength: 1 }),
});
export type InlineMessageAttachment = Static<typeof InlineMessageAttachmentSchema>;

export const WorkspaceMessageAttachmentSchema = obj({
  kind: lit("workspace"),
  workspace: int({ minimum: 0 }),
  path: str({ minLength: 1 }),
  name: opt(str({ minLength: 1 })),
  mimeType: opt(str({ minLength: 1 })),
});
export type WorkspaceMessageAttachment = Static<typeof WorkspaceMessageAttachmentSchema>;

export const MessageAttachmentSchema = union([
  InlineMessageAttachmentSchema,
  WorkspaceMessageAttachmentSchema,
]);
export type MessageAttachment = Static<typeof MessageAttachmentSchema>;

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

export const ListProjectFilesResponseSchema = obj({
  files: arr(WorkspaceFileSchema),
});
export type ListProjectFilesResponse = Static<typeof ListProjectFilesResponseSchema>;

export const SendMessageRequestSchema = union([
  obj({
    text: str({ minLength: 1 }),
    whenBusy: opt(WhenBusySchema),
    attachments: opt(arr(MessageAttachmentSchema, { maxItems: MAX_MESSAGE_ATTACHMENTS })),
  }),
  obj({
    text: opt(str()),
    whenBusy: opt(WhenBusySchema),
    attachments: arr(MessageAttachmentSchema, {
      minItems: 1,
      maxItems: MAX_MESSAGE_ATTACHMENTS,
    }),
  }),
]);
export type SendMessageRequest = Static<typeof SendMessageRequestSchema>;

export const SendMessageResponseSchema = obj({
  submissionId: int({ minimum: 1 }),
  status: SubmissionStatusSchema,
});
export type SendMessageResponse = Static<typeof SendMessageResponseSchema>;

const BACKGROUND_TASK_RECORD_PROPERTIES = {
  id: str({ minLength: 1 }),
  durableTaskId: opt(int({ minimum: 1 })),
  shell: opt(TaskShellSchema),
  command: str(),
  cwd: opt(str()),
  status: BackgroundTaskStatusSchema,
  exitCode: opt(int()),
  error: opt(str()),
  logPath: opt(str()),
  logTruncated: opt(bool()),
  logError: opt(str()),
  cancelReason: opt(TaskCancelReasonSchema),
  startedAt: num(),
  endedAt: opt(num()),
} as const;

export const BackgroundTaskRecordSchema = obj(BACKGROUND_TASK_RECORD_PROPERTIES);
export type BackgroundTaskRecordPayload = Static<typeof BackgroundTaskRecordSchema>;
export type BackgroundTaskRecord = BackgroundTaskRecordPayload;

export const ProjectTaskItemSchema = obj({
  ...BACKGROUND_TASK_RECORD_PROPERTIES,
  workerId: WorkerIdSchema,
});
export type ProjectTaskItemPayload = Static<typeof ProjectTaskItemSchema>;
export type ProjectTaskItem = ProjectTaskItemPayload;

export const ListProjectTasksResponseSchema = obj({ tasks: arr(ProjectTaskItemSchema) });
export type ListProjectTasksResponse = Static<typeof ListProjectTasksResponseSchema>;

export const WorkerBoardItemSchema = obj({
  id: WorkerIdSchema,
  ticketId: TicketIdSchema,
  name: str({ minLength: 1 }),
  cwd: str({ minLength: 1 }),
  conversationId: int({ minimum: 1 }),
  profile: opt(str({ minLength: 1 })),
  model: opt(ModelChoiceSchema),
  reportedFailure: opt(int({ minimum: 1 })),
  createdAt: num(),
  closedAt: opt(num()),
  status: WorkerStatusSchema,
  activeTaskCount: int({ minimum: 0 }),
  tasks: arr(BackgroundTaskRecordSchema),
});
export type WorkerBoardItemPayload = Static<typeof WorkerBoardItemSchema>;

export const TicketRecordSchema = obj({
  id: TicketIdSchema,
  title: str({ minLength: 1 }),
  body: str(),
  todos: arr(TicketTodoItemSchema),
  status: TicketStatusSchema,
  workerId: opt(WorkerIdSchema),
  note: opt(str()),
  createdAt: num(),
  updatedAt: num(),
  closedAt: opt(num()),
});
export type TicketRecordPayload = Static<typeof TicketRecordSchema>;
export type TicketRecord = TicketRecordPayload;

export const CreateTicketRequestSchema = obj({
  title: str({ minLength: 1 }),
  body: opt(str()),
  todos: opt(arr(TicketTodoItemSchema)),
});
export type CreateTicketRequest = Static<typeof CreateTicketRequestSchema>;

export const UpdateTicketRequestSchema = obj({
  title: opt(str({ minLength: 1 })),
  body: opt(str()),
  todos: opt(arr(TicketTodoItemSchema)),
  status: opt(oneOf(["done", "cancelled"])),
  note: opt(nullable(str())),
});
export type UpdateTicketRequest = Static<typeof UpdateTicketRequestSchema>;

export const TicketResponseSchema = obj({ ticket: TicketRecordSchema });
export type TicketResponse = Static<typeof TicketResponseSchema>;

export const DeleteTicketResponseSchema = obj({ ok: lit(true), id: TicketIdSchema });
export type DeleteTicketResponse = Static<typeof DeleteTicketResponseSchema>;

export const QuestionItemSchema = obj({
  question: str({ minLength: 1 }),
  options: opt(arr(str({ minLength: 1 }))),
  recommended: opt(str()),
});
export type QuestionItemPayload = Static<typeof QuestionItemSchema>;
export type QuestionItem = QuestionItemPayload;

export const QuestionRecordSchema = obj({
  id: QuestionIdSchema,
  items: arr(QuestionItemSchema),
  answers: opt(arr(str())),
  askedAt: num(),
  answeredAt: opt(num()),
  withdrawnAt: opt(num()),
});
export type QuestionRecordPayload = Static<typeof QuestionRecordSchema>;
export type QuestionRecord = QuestionRecordPayload;

export const BoardViewSchema = obj({
  workers: arr(WorkerBoardItemSchema),
  tickets: arr(TicketRecordSchema),
  questions: arr(QuestionRecordSchema),
});
export type BoardViewPayload = Static<typeof BoardViewSchema>;

export const AllBoardsSnapshotEventSchema = obj({
  boards: map(BoardViewSchema),
});
export type AllBoardsSnapshotEvent = Static<typeof AllBoardsSnapshotEventSchema>;

export const AllBoardsUpdateEventSchema = obj({
  projectId: ProjectIdSchema,
  board: BoardViewSchema,
});
export type AllBoardsUpdateEvent = Static<typeof AllBoardsUpdateEventSchema>;

export const AllBoardsRemovedEventSchema = obj({
  projectId: ProjectIdSchema,
});
export type AllBoardsRemovedEvent = Static<typeof AllBoardsRemovedEventSchema>;

export const AnswerQuestionRequestSchema = obj({
  answers: arr(str(), { minItems: 1 }),
});
export type AnswerQuestionRequest = Static<typeof AnswerQuestionRequestSchema>;

export const AnswerQuestionResponseSchema = obj({ question: QuestionRecordSchema });
export type AnswerQuestionResponse = Static<typeof AnswerQuestionResponseSchema>;

export const TaskOutputSliceSchema = obj({
  text: str(),
  totalBytes: int({ minimum: 0 }),
  truncated: bool(),
  fromByte: int({ minimum: 0 }),
  endByte: int({ minimum: 0 }),
  matchedLines: opt(int({ minimum: 0 })),
  totalMatchedLines: opt(int({ minimum: 0 })),
  scanTruncated: opt(bool()),
});
export type TaskOutputSlice = Static<typeof TaskOutputSliceSchema>;
export const OutputSliceSchema = TaskOutputSliceSchema;
export type OutputSlice = TaskOutputSlice;

export const ListWorkerTasksResponseSchema = obj({ tasks: arr(BackgroundTaskRecordSchema) });
export type ListWorkerTasksResponse = Static<typeof ListWorkerTasksResponseSchema>;

export const ReadWorkerTaskResponseSchema = obj({
  task: BackgroundTaskRecordSchema,
  output: TaskOutputSliceSchema,
});
export type ReadWorkerTaskResponse = Static<typeof ReadWorkerTaskResponseSchema>;

export const KillWorkerTaskResponseSchema = obj({ task: BackgroundTaskRecordSchema });
export type KillWorkerTaskResponse = Static<typeof KillWorkerTaskResponseSchema>;

export const TaskStreamSnapshotEventSchema = obj({
  task: BackgroundTaskRecordSchema,
  output: OutputSliceSchema,
});
export type TaskStreamSnapshotEvent = Static<typeof TaskStreamSnapshotEventSchema>;

export const TaskStreamChunkEventSchema = obj({
  text: str(),
  fromByte: int({ minimum: 0 }),
  endByte: int({ minimum: 0 }),
  totalBytes: int({ minimum: 0 }),
});
export type TaskStreamChunkEvent = Static<typeof TaskStreamChunkEventSchema>;

export const CompactConversationRequestSchema = obj({
  instructions: opt(str()),
});
export type CompactConversationRequest = Static<typeof CompactConversationRequestSchema>;

export const ClearConversationRequestSchema = obj({
  handoff: opt(str()),
});
export type ClearConversationRequest = Static<typeof ClearConversationRequestSchema>;

export const SpawnWorkerRequestSchema = obj({
  ticketId: opt(str({ minLength: 1 })),
  title: opt(str({ minLength: 1 })),
  body: opt(str()),
  todos: opt(arr(TicketTodoItemSchema)),
  name: opt(str({ minLength: 1 })),
  prompt: opt(str()),
  cwd: opt(str({ minLength: 1 })),
  profile: opt(str({ minLength: 1 })),
});
export type SpawnWorkerRequest = Static<typeof SpawnWorkerRequestSchema>;

export const SpawnWorkerResponseSchema = obj({
  workerId: WorkerIdSchema,
  ticketId: TicketIdSchema,
  conversationId: int({ minimum: 1 }),
  name: str({ minLength: 1 }),
  cwd: str({ minLength: 1 }),
  profile: opt(str({ minLength: 1 })),
  status: lit("queued"),
});
export type SpawnWorkerResponse = Static<typeof SpawnWorkerResponseSchema>;

export const UpdateWorkerRequestSchema = obj({
  model: opt(nullable(ModelChoiceSchema)),
});
export type UpdateWorkerRequest = Static<typeof UpdateWorkerRequestSchema>;

export const WorkerRecordSchema = obj({
  id: WorkerIdSchema,
  ticketId: TicketIdSchema,
  name: str({ minLength: 1 }),
  cwd: str({ minLength: 1 }),
  conversationId: int({ minimum: 1 }),
  profile: opt(str({ minLength: 1 })),
  model: opt(ModelChoiceSchema),
  reportedFailure: opt(int({ minimum: 1 })),
  createdAt: num(),
  closedAt: opt(num()),
  status: WorkerStatusSchema,
});
export type WorkerRecordPayload = Static<typeof WorkerRecordSchema>;

export const WorkerResponseSchema = obj({ worker: WorkerRecordSchema });
export type WorkerResponse = Static<typeof WorkerResponseSchema>;

export const TaskStreamStatusEventSchema = obj({ task: BackgroundTaskRecordSchema });
export type TaskStreamStatusEvent = Static<typeof TaskStreamStatusEventSchema>;
