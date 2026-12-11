import { arr, bool, int, num, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-schema";
import {
  BackgroundTaskStatusSchema,
  TaskCancelReasonSchema,
  TaskShellSchema,
  TicketIdSchema,
} from "./common.ts";

const BACKGROUND_TASK_RECORD_PROPERTIES = {
  id: str({ minLength: 1 }),
  durableTaskId: opt(int({ minimum: 1 })),
  pid: opt(int({ minimum: 1 })),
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
  ticketId: opt(TicketIdSchema),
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

export const ListProjectTasksResponseSchema = obj({
  tasks: arr(ProjectTaskItemSchema),
});
export type ListProjectTasksResponse = Static<typeof ListProjectTasksResponseSchema>;

export const TaskActivityEventSchema = obj({
  kind: oneOf(["started", "changed", "ended"]),
  task: ProjectTaskItemSchema,
});
export type TaskActivityEvent = Static<typeof TaskActivityEventSchema>;

export const ListTasksResponseSchema = obj({
  tasks: arr(BackgroundTaskRecordSchema),
});
export type ListTasksResponse = Static<typeof ListTasksResponseSchema>;

export const ReadTaskResponseSchema = obj({
  task: BackgroundTaskRecordSchema,
  output: TaskOutputSliceSchema,
});
export type ReadTaskResponse = Static<typeof ReadTaskResponseSchema>;

export const KillTaskResponseSchema = obj({
  task: BackgroundTaskRecordSchema,
});
export type KillTaskResponse = Static<typeof KillTaskResponseSchema>;
