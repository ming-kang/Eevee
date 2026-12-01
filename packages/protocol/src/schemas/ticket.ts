import {
  arr,
  bool,
  int,
  lit,
  nullable,
  num,
  obj,
  opt,
  type Static,
  str,
  union,
} from "@earendil-works/pi-schema";
import { MAX_MESSAGE_ATTACHMENTS } from "../file-parts.ts";
import {
  BackgroundTaskStatusSchema,
  CreateTicketTodoItemSchema,
  ModelChoiceSchema,
  RunFailureSummarySchema,
  TaskCancelReasonSchema,
  TaskShellSchema,
  TicketActivitySchema,
  TicketDisplayStatusSchema,
  TicketIdSchema,
  TicketStatusSchema,
  TicketTodoItemSchema,
  TicketTodoOpSchema,
} from "./common.ts";
import { MessageAttachmentSchema } from "./conversation.ts";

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
  lastOutputAt: opt(num()),
  endedAt: opt(num()),
} as const;

export const BackgroundTaskRecordSchema = obj(BACKGROUND_TASK_RECORD_PROPERTIES);
export type BackgroundTaskRecordPayload = Static<typeof BackgroundTaskRecordSchema>;
export type BackgroundTaskRecord = BackgroundTaskRecordPayload;

export const ProjectTaskItemSchema = obj({
  ...BACKGROUND_TASK_RECORD_PROPERTIES,
  ticketId: TicketIdSchema,
});
export type ProjectTaskItem = Static<typeof ProjectTaskItemSchema>;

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

export const TaskStreamStatusEventSchema = obj({
  task: BackgroundTaskRecordSchema,
});
export type TaskStreamStatusEvent = Static<typeof TaskStreamStatusEventSchema>;

export const TicketExecutionSchema = obj({
  conversationId: int({ minimum: 1 }),
  cwd: str({ minLength: 1 }),
  profile: opt(str({ minLength: 1 })),
  model: opt(ModelChoiceSchema),
  epoch: int({ minimum: 1 }),
  reportedFailure: opt(int({ minimum: 1 })),
  closedAt: opt(num()),
});
export type TicketExecution = Static<typeof TicketExecutionSchema>;

export const TicketRecordSchema = obj({
  id: TicketIdSchema,
  title: str({ minLength: 1 }),
  body: str(),
  todos: arr(TicketTodoItemSchema),
  status: TicketStatusSchema,
  revision: int({ minimum: 1 }),
  note: opt(str()),
  sourceTicketId: opt(TicketIdSchema),
  execution: opt(TicketExecutionSchema),
  createdAt: num(),
  updatedAt: num(),
  closedAt: opt(num()),
});
export type TicketRecord = Static<typeof TicketRecordSchema>;

export const TicketViewSchema = obj({
  ticket: TicketRecordSchema,
  displayStatus: TicketDisplayStatusSchema,
  activity: opt(TicketActivitySchema),
  activeTaskCount: int({ minimum: 0 }),
  tasks: arr(BackgroundTaskRecordSchema),
  pendingInboxCount: int({ minimum: 0 }),
  runFailure: opt(RunFailureSummarySchema),
});
export type TicketView = Static<typeof TicketViewSchema>;

export const CreateTicketRequestSchema = obj({
  title: str({ minLength: 1 }),
  body: opt(str()),
  todos: opt(arr(CreateTicketTodoItemSchema)),
});
export type CreateTicketRequest = Static<typeof CreateTicketRequestSchema>;

export const EditTicketRequestSchema = obj({
  expectedRevision: int({ minimum: 1 }),
  title: opt(str({ minLength: 1 })),
  body: opt(str()),
  todoOps: opt(arr(TicketTodoOpSchema, { minItems: 1 })),
  note: opt(nullable(str())),
});
export type EditTicketRequest = Static<typeof EditTicketRequestSchema>;

export const StartTicketRequestSchema = obj({
  prompt: opt(str()),
  cwd: opt(str({ minLength: 1 })),
  profile: opt(str({ minLength: 1 })),
  model: opt(ModelChoiceSchema),
});
export type StartTicketRequest = Static<typeof StartTicketRequestSchema>;

export const SendMessageRequestSchema = union([
  obj({
    text: str({ minLength: 1 }),
    attachments: opt(arr(MessageAttachmentSchema, { maxItems: MAX_MESSAGE_ATTACHMENTS })),
  }),
  obj({
    text: opt(str()),
    attachments: arr(MessageAttachmentSchema, {
      minItems: 1,
      maxItems: MAX_MESSAGE_ATTACHMENTS,
    }),
  }),
]);
export type SendMessageRequest = Static<typeof SendMessageRequestSchema>;

export const SendTicketMessageRequestSchema = union([
  obj({
    text: str({ minLength: 1 }),
    attachments: opt(arr(MessageAttachmentSchema, { maxItems: MAX_MESSAGE_ATTACHMENTS })),
    profile: opt(str({ minLength: 1 })),
    model: opt(ModelChoiceSchema),
  }),
  obj({
    text: opt(str()),
    attachments: arr(MessageAttachmentSchema, {
      minItems: 1,
      maxItems: MAX_MESSAGE_ATTACHMENTS,
    }),
    profile: opt(str({ minLength: 1 })),
    model: opt(ModelChoiceSchema),
  }),
]);
export type SendTicketMessageRequest = Static<typeof SendTicketMessageRequestSchema>;

export const CloseTicketRequestSchema = obj({
  note: opt(str()),
});
export type CloseTicketRequest = Static<typeof CloseTicketRequestSchema>;

export const TicketViewResponseSchema = obj({
  ticket: TicketViewSchema,
});
export type TicketViewResponse = Static<typeof TicketViewResponseSchema>;

export const DeleteTicketResponseSchema = obj({
  ok: lit(true),
  id: TicketIdSchema,
});
export type DeleteTicketResponse = Static<typeof DeleteTicketResponseSchema>;

export const ListProjectTasksResponseSchema = obj({
  tasks: arr(ProjectTaskItemSchema),
});
export type ListProjectTasksResponse = Static<typeof ListProjectTasksResponseSchema>;

export const ListTicketTasksResponseSchema = obj({
  tasks: arr(BackgroundTaskRecordSchema),
});
export type ListTicketTasksResponse = Static<typeof ListTicketTasksResponseSchema>;

export const ReadTicketTaskResponseSchema = obj({
  task: BackgroundTaskRecordSchema,
  output: TaskOutputSliceSchema,
});
export type ReadTicketTaskResponse = Static<typeof ReadTicketTaskResponseSchema>;

export const KillTicketTaskResponseSchema = obj({
  task: BackgroundTaskRecordSchema,
});
export type KillTicketTaskResponse = Static<typeof KillTicketTaskResponseSchema>;
