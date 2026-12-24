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
  RunFailureSummarySchema,
  RunOutcomeSchema,
  TicketId,
  WorkerId,
  WorkerTitleSchema,
} from "./common.ts";

export const EVENT_TEXT_CHARS = 200;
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
  event("ticket.closed", { by: ActorSchema }),
  event("ticket.opened", { by: ActorSchema }),
  event("run.assigned", { title: WorkerTitleSchema }),
  event("run.queued", { position: int({ minimum: 1 }) }),
  event("run.started", {}),
  event("run.steered", { preview: str() }),
  event("run.waiting", {}),
  event("run.ended", {
    outcome: RunOutcomeSchema,
    reason: opt(str()),
    entryId: opt(int({ minimum: 1 })),
  }),
  event("worker.closed", { by: ActorSchema }),
  event("task.started", { taskId: BackgroundTaskId.schema, command: str() }),
  event("task.ended", {
    taskId: BackgroundTaskId.schema,
    status: BackgroundTaskStatusSchema,
    exitCode: opt(int()),
  }),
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

const TodoProgressSchema = obj({
  total: int({ minimum: 0 }),
  completed: int({ minimum: 0 }),
});

export const TicketSummarySchema = obj({
  id: TicketId.schema,
  title: str({ minLength: 1 }),
  closedAt: opt(num()),
  activity: opt(oneOf(["running", "idle"])),
  profile: opt(str()),
  preview: opt(str()),
  todoProgress: TodoProgressSchema,
  lastWorker: opt(LastWorkerSchema),
  activeTasks: int({ minimum: 0 }),
  failedTasks: int({ minimum: 0 }),
  createdAt: num(),
  updatedAt: num(),
});
export type TicketSummary = Static<typeof TicketSummarySchema>;

export const TicketMatchSchema = obj({
  ticketId: TicketId.schema,
  where: oneOf(["content", "question", "worker"]),
  text: str(),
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
