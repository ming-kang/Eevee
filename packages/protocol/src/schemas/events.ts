import {
  arr,
  bool,
  int,
  lit,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
  union,
} from "@earendil-works/pi-schema";
import {
  ActorSchema,
  BackgroundTaskId,
  BackgroundTaskStatusSchema,
  EntryRefSchema,
  RunFailureSummarySchema,
  RunOutcomeSchema,
  TicketId,
  TodoId,
  WorkerId,
  WorkerTitleSchema,
} from "./common.ts";
import {
  BlockedReasonSchema,
  ReportDescriptionSchema,
  TicketAcceptanceSchema,
  TicketActivitySchema,
  TicketStatusSchema,
  TicketTodoSchema,
} from "./ticket.ts";

export const EVENT_TEXT_CHARS = 200;
export const PROGRESS_CHARS = 500;
export const REPORT_PREVIEW_CHARS = 280;
export const TICKET_PREVIEW_CHARS = 200;

const event = <T extends string, D extends Parameters<typeof obj>[0]>(type: T, data: D) =>
  obj({
    seq: int({ minimum: 1 }),
    at: num(),
    workerId: opt(WorkerId.schema),
    type: lit(type),
    data: obj(data),
  });

export const TicketEventSchema = union([
  event("ticket.created", {}),
  event("ticket.edited", {}),
  event("ticket.status", {
    from: TicketStatusSchema,
    to: TicketStatusSchema,
    reason: opt(BlockedReasonSchema),
  }),
  event("run.assigned", { title: WorkerTitleSchema }),
  event("run.queued", { position: int({ minimum: 1 }) }),
  event("run.started", {}),
  event("run.steered", { preview: str() }),
  event("run.waiting", {}),
  event("run.stopping", { by: ActorSchema }),
  event("run.ended", {
    outcome: RunOutcomeSchema,
    reason: opt(str()),
    replyRef: opt(EntryRefSchema),
  }),
  event("progress.set", { text: str() }),
  event("todo.checked", { text: str(), done: bool() }),
  event("task.started", { taskId: BackgroundTaskId.schema, command: str() }),
  event("task.ended", {
    taskId: BackgroundTaskId.schema,
    status: BackgroundTaskStatusSchema,
    exitCode: opt(int()),
  }),
  event("report.described", { description: ReportDescriptionSchema, saved: bool() }),
  event("question.created", {}),
  event("question.resolved", { how: oneOf(["answered", "withdrawn"]) }),
]);
export type TicketEvent = Static<typeof TicketEventSchema>;
export type TicketEventType = TicketEvent["type"];
export type TicketEventOf<T extends TicketEventType> = Extract<TicketEvent, { type: T }>;

const LastWorkerSchema = obj({
  workerId: WorkerId.schema,
  title: WorkerTitleSchema,
  failure: opt(RunFailureSummarySchema),
  text: opt(str()),
});

export const TicketWorkerProgressSchema = obj({
  workerId: WorkerId.schema,
  dispatchNo: int({ minimum: 1 }),
  title: WorkerTitleSchema,
  phase: opt(oneOf(["queued", "waiting"])),
  progress: opt(str()),
});
export type TicketWorkerProgress = Static<typeof TicketWorkerProgressSchema>;

export const TicketSummarySchema = obj({
  partial: opt(lit(true)),
  specVersion: int({ minimum: 1 }),
  id: TicketId.schema,
  title: str({ minLength: 1 }),
  status: TicketStatusSchema,
  blockedReason: opt(BlockedReasonSchema),
  aside: opt(lit(true)),
  activity: opt(TicketActivitySchema),
  profile: opt(str({ minLength: 1 })),
  workerProgress: opt(arr(TicketWorkerProgressSchema)),
  preview: opt(str()),
  todos: arr(TicketTodoSchema),
  lastWorker: opt(LastWorkerSchema),
  acceptance: opt(TicketAcceptanceSchema),
  activeTasks: int({ minimum: 0 }),
  failedTasks: int({ minimum: 0 }),
  createdAt: num(),
  updatedAt: num(),
  revision: int({ minimum: 1 }),
});
export type TicketSummary = Static<typeof TicketSummarySchema>;

const TicketMatchSchema = obj({
  ticketId: TicketId.schema,
  where: oneOf(["requirements", "todo", "question", "delivery", "worker"]),
  text: str(),
  todoId: opt(TodoId.schema),
  workerId: opt(WorkerId.schema),
});
export type TicketMatch = Static<typeof TicketMatchSchema>;

export const SearchTicketsResponseSchema = obj({
  tickets: arr(TicketSummarySchema),
  matches: arr(TicketMatchSchema),
  more: bool(),
});
export type SearchTicketsResponse = Static<typeof SearchTicketsResponseSchema>;

export const TicketEventsResponseSchema = obj({
  events: arr(TicketEventSchema),
  trimmedBefore: opt(int({ minimum: 1 })),
  more: bool(),
});
export type TicketEventsResponse = Static<typeof TicketEventsResponseSchema>;

export const EventsResetFrameSchema = obj({
  reason: oneOf(["overflow", "gap", "restart", "too_large"]),
  bytes: opt(int({ minimum: 0 })),
  limit: opt(int({ minimum: 1 })),
});
export type EventsResetFrame = Static<typeof EventsResetFrameSchema>;
