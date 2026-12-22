import { arr, bool, int, num, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-schema";
import {
  BackgroundTaskId,
  BackgroundTaskStatusSchema,
  TaskCancelReasonSchema,
  TaskShellSchema,
  TicketId,
  validateWithSchema,
  WorkerId,
} from "./common.ts";

const BACKGROUND_TASK_RECORD_PROPERTIES = {
  id: BackgroundTaskId.schema,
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
  detached: opt(bool()),
  cancelReason: opt(TaskCancelReasonSchema),
  startedAt: num(),
  lastOutputAt: opt(num()),
  endedAt: opt(num()),
} as const;

export const BackgroundTaskRecordSchema = obj(BACKGROUND_TASK_RECORD_PROPERTIES);
export type BackgroundTaskRecord = Static<typeof BackgroundTaskRecordSchema>;

export const TASK_NOTIFICATION_ENTRY_KIND = "eevee.task-notification";

const TaskNotificationSchema = obj({
  taskId: BackgroundTaskId.schema,
  command: str(),
  status: oneOf(["completed", "failed", "timed_out", "cancelled", "interrupted"]),
  exitCode: opt(int()),
  error: opt(str()),
  cancelReason: opt(TaskCancelReasonSchema),
  pid: opt(int({ minimum: 1 })),
  logPath: opt(str()),
  logBytes: opt(int({ minimum: 0 })),
});
export type TaskNotification = Static<typeof TaskNotificationSchema>;

export function parseTaskNotification(raw: unknown): TaskNotification | undefined {
  const result = validateWithSchema(TaskNotificationSchema, raw);
  return result.ok ? result.value : undefined;
}

const ProjectTaskItemSchema = obj({
  ...BACKGROUND_TASK_RECORD_PROPERTIES,
  ticketId: opt(TicketId.schema),
  workerId: opt(WorkerId.schema),
});
export type ProjectTaskItem = Static<typeof ProjectTaskItemSchema>;

export type TaskOwner =
  | { readonly kind: "router" }
  | { readonly kind: "ticket"; readonly ticketId: TicketId; readonly workerId: WorkerId };

const TaskOutputSliceSchema = obj({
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

export const TaskStreamChunkEventSchema = obj({
  text: str(),
  fromByte: int({ minimum: 0 }),
  endByte: int({ minimum: 0 }),
  totalBytes: int({ minimum: 0 }),
});
export type TaskStreamChunkEvent = Static<typeof TaskStreamChunkEventSchema>;

export const ListProjectTasksResponseSchema = obj({
  tasks: arr(ProjectTaskItemSchema),
});
export type ListProjectTasksResponse = Static<typeof ListProjectTasksResponseSchema>;

export const ListTasksResponseSchema = obj({
  tasks: arr(BackgroundTaskRecordSchema),
});
export type ListTasksResponse = Static<typeof ListTasksResponseSchema>;

export const ReadTaskResponseSchema = obj({
  task: BackgroundTaskRecordSchema,
  output: TaskOutputSliceSchema,
});
export type ReadTaskResponse = Static<typeof ReadTaskResponseSchema>;

export const TaskResponseSchema = obj({
  task: BackgroundTaskRecordSchema,
});
export type TaskResponse = Static<typeof TaskResponseSchema>;
