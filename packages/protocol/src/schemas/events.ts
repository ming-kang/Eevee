import {
  arr,
  bool,
  int,
  lit,
  nullable,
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
  ModelChoiceSchema,
  QuestionId,
  RunFailureSummarySchema,
  RunOutcomeSchema,
  TicketId,
  TodoId,
  WorkerId,
  WorkerTitleSchema,
} from "./common.ts";
import { RouterQuestionSchema } from "./question.ts";
import {
  BlockedReasonSchema,
  ReportDescriptionSchema,
  TicketAcceptanceSchema,
  TicketActivitySchema,
  TicketStatusSchema,
  TicketTodoSchema,
} from "./ticket.ts";

export const EVENT_PAYLOAD_LIMIT_BYTES = 4096;
export const STEER_PREVIEW_CHARS = 200;
export const PROGRESS_CHARS = 500;
export const REPORT_PREVIEW_CHARS = 280;
export const TASK_COMMAND_CHARS = 200;
export const TICKET_PREVIEW_CHARS = 200;

const TicketEditedFieldSchema = oneOf(["title", "body", "todos", "profile"]);
export type TicketEditedField = Static<typeof TicketEditedFieldSchema>;

const TaskOwnerKindSchema = oneOf(["ticket", "router"]);

const QuestionResolutionSchema = oneOf(["answered", "withdrawn"]);

const ENVELOPE = {
  seq: int({ minimum: 1 }),
  v: int({ minimum: 1 }),
  at: num(),
  ticketId: opt(TicketId.schema),
  dispatchNo: opt(int({ minimum: 1 })),
  workerId: opt(WorkerId.schema),
  rev: opt(int({ minimum: 1 })),
  truncated: opt(bool()),
} as const;

const event = <T extends string, D extends Parameters<typeof obj>[0]>(type: T, data: D) =>
  obj({ ...ENVELOPE, type: lit(type), data: obj(data) });

const TicketCreatedEventSchema = event("ticket.created", {
  specVersion: int({ minimum: 1 }),
  title: str(),
  todos: arr(TicketTodoSchema),
  profile: opt(str()),
  preview: opt(str()),
});
const TicketEditedEventSchema = event("ticket.edited", {
  specVersion: int({ minimum: 1 }),
  fields: arr(TicketEditedFieldSchema),
  title: opt(str()),
  todos: opt(arr(TicketTodoSchema)),
  profile: opt(nullable(str())),
  preview: opt(nullable(str())),
});
const TicketStatusEventSchema = event("ticket.status", {
  from: TicketStatusSchema,
  to: TicketStatusSchema,
  acceptance: opt(TicketAcceptanceSchema),
  reason: opt(BlockedReasonSchema),
});
const TicketSeenEventSchema = event("ticket.seen", {});
const TicketDeletedEventSchema = event("ticket.deleted", { ticketId: TicketId.schema });
const RunAssignedEventSchema = event("run.assigned", { title: WorkerTitleSchema });
const RunStoppingEventSchema = event("run.stopping", { by: ActorSchema });
const RunQueuedEventSchema = event("run.queued", { position: int({ minimum: 1 }) });
const RunWaitingEventSchema = event("run.waiting", {});
const RunStartedEventSchema = event("run.started", {
  model: opt(ModelChoiceSchema),
  profile: opt(str()),
});
const RunSteeredEventSchema = event("run.steered", { preview: str(), by: lit("router") });
const ProgressSetEventSchema = event("progress.set", { text: str() });
export const TodoCheckedEventSchema = event("todo.checked", {
  todoId: TodoId.schema,
  text: str(),
  done: bool(),
  by: lit("router"),
});
const TaskStartedEventSchema = event("task.started", {
  taskId: BackgroundTaskId.schema,
  owner: TaskOwnerKindSchema,
  command: str(),
});
const TaskEndedEventSchema = event("task.ended", {
  taskId: BackgroundTaskId.schema,
  owner: TaskOwnerKindSchema,
  status: BackgroundTaskStatusSchema,
  exitCode: opt(int()),
  durationMs: num({ minimum: 0 }),
});
const RunEndedEventSchema = event("run.ended", {
  outcome: RunOutcomeSchema,
  by: opt(ActorSchema),
  reason: opt(str()),
  detail: opt(str()),
  preview: opt(str()),
  replyRef: opt(EntryRefSchema),
  editedCount: opt(int({ minimum: 0 })),
  durationMs: num({ minimum: 0 }),
});
export const ReportDescribedEventSchema = obj({
  ...ENVELOPE,
  type: lit("report.described"),
  ticketId: TicketId.schema,
  dispatchNo: int({ minimum: 1 }),
  workerId: WorkerId.schema,
  data: obj({ description: ReportDescriptionSchema, saved: bool() }),
});
const QuestionCreatedEventSchema = event("question.created", {
  questionId: QuestionId.schema,
  item: RouterQuestionSchema,
});
const QuestionResolvedEventSchema = event("question.resolved", {
  questionId: QuestionId.schema,
  how: QuestionResolutionSchema,
  item: RouterQuestionSchema,
});
const RouterRunStartedEventSchema = event("router.run.started", {});
const RouterRunEndedEventSchema = event("router.run.ended", {
  outcome: oneOf(["completed", "failed", "aborted"]),
  reason: opt(str()),
});
const RouterNotifiedEventSchema = event("router.notified", {
  noticeIds: arr(int({ minimum: 1 })),
});

export const EeveeEventSchema = union([
  TicketCreatedEventSchema,
  TicketEditedEventSchema,
  TicketStatusEventSchema,
  TicketSeenEventSchema,
  TicketDeletedEventSchema,
  RunAssignedEventSchema,
  RunQueuedEventSchema,
  RunWaitingEventSchema,
  RunStartedEventSchema,
  RunSteeredEventSchema,
  RunStoppingEventSchema,
  ProgressSetEventSchema,
  TodoCheckedEventSchema,
  TaskStartedEventSchema,
  TaskEndedEventSchema,
  RunEndedEventSchema,
  ReportDescribedEventSchema,
  QuestionCreatedEventSchema,
  QuestionResolvedEventSchema,
  RouterRunStartedEventSchema,
  RouterRunEndedEventSchema,
  RouterNotifiedEventSchema,
]);
export type EeveeEvent = Static<typeof EeveeEventSchema>;
export type EeveeEventType = EeveeEvent["type"];
export type EeveeEventOf<T extends EeveeEventType> = Extract<EeveeEvent, { type: T }>;

export const EVENT_VERSIONS: { readonly [T in EeveeEventType]: number } = {
  "ticket.created": 1,
  "ticket.edited": 1,
  "ticket.status": 1,
  "ticket.seen": 1,
  "ticket.deleted": 1,
  "run.assigned": 1,
  "run.queued": 1,
  "run.waiting": 1,
  "run.started": 1,
  "run.steered": 1,
  "run.stopping": 1,
  "progress.set": 1,
  "todo.checked": 1,
  "task.started": 1,
  "task.ended": 1,
  "run.ended": 1,
  "report.described": 1,
  "question.created": 1,
  "question.resolved": 1,
  "router.run.started": 1,
  "router.run.ended": 1,
  "router.notified": 1,
};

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
  events: arr(EeveeEventSchema),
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
