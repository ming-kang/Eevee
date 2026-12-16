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
  BackgroundTaskStatusSchema,
  EntryRefSchema,
  InboxIdSchema,
  InboxKindSchema,
  ModelChoiceSchema,
  RunFailureSummarySchema,
  RunOutcomeSchema,
  TicketIdSchema,
  WorkerTitleSchema,
} from "./common.ts";
import { InboxItemSchema } from "./inbox.ts";
import {
  ReportDescriptionSchema,
  TicketAcceptanceSchema,
  TicketStatusSchema,
  TicketTodoSchema,
} from "./ticket.ts";
import { TodayDateSchema } from "./today.ts";

export const EVENT_PAYLOAD_LIMIT_BYTES = 4096;
export const STEER_PREVIEW_CHARS = 200;
export const PROGRESS_CHARS = 500;
export const REPORT_PREVIEW_CHARS = 280;
export const TASK_COMMAND_CHARS = 200;
export const TICKET_PREVIEW_CHARS = 200;
export const TODAY_NODE_IDS_LIMIT = 20;

export const TicketEditedFieldSchema = oneOf(["title", "body", "todos", "profile"]);
export type TicketEditedField = Static<typeof TicketEditedFieldSchema>;

export const TaskOwnerKindSchema = oneOf(["ticket", "router"]);
export type TaskOwnerKind = Static<typeof TaskOwnerKindSchema>;

export const InboxResolutionSchema = oneOf(["answered", "dismissed", "withdrawn"]);
export type InboxResolution = Static<typeof InboxResolutionSchema>;

const ENVELOPE = {
  seq: int({ minimum: 1 }),
  v: int({ minimum: 1 }),
  at: num(),
  ticketId: opt(TicketIdSchema),
  run: opt(int({ minimum: 1 })),
  conversationId: opt(int({ minimum: 1 })),
  rev: opt(int({ minimum: 1 })),
  truncated: opt(bool()),
} as const;

const event = <T extends string, D extends Parameters<typeof obj>[0]>(type: T, data: D) =>
  obj({ ...ENVELOPE, type: lit(type), data: obj(data) });

export const TicketCreatedEventSchema = event("ticket.created", {
  specVersion: int({ minimum: 1 }),
  title: str(),
  todos: arr(TicketTodoSchema),
  profile: opt(str()),
  preview: opt(str()),
});
export const TicketEditedEventSchema = event("ticket.edited", {
  specVersion: int({ minimum: 1 }),
  fields: arr(TicketEditedFieldSchema),
  title: opt(str()),
  todos: opt(arr(TicketTodoSchema)),
  profile: opt(nullable(str())),
  preview: opt(nullable(str())),
});
export const TicketStatusEventSchema = event("ticket.status", {
  from: TicketStatusSchema,
  to: TicketStatusSchema,
  acceptance: opt(TicketAcceptanceSchema),
  workerTitle: opt(WorkerTitleSchema),
});
export const TicketSeenEventSchema = event("ticket.seen", {});
export const TicketDeletedEventSchema = event("ticket.deleted", { ticketId: TicketIdSchema });
export const RunQueuedEventSchema = event("run.queued", { position: int({ minimum: 1 }) });
export const RunStartedEventSchema = event("run.started", {
  model: opt(ModelChoiceSchema),
  profile: opt(str()),
});
export const RunSteeredEventSchema = event("run.steered", { preview: str(), by: ActorSchema });
export const ProgressSetEventSchema = event("progress.set", { text: str() });
export const TodoCheckedEventSchema = event("todo.checked", {
  todoId: str(),
  text: str(),
  done: bool(),
  by: ActorSchema,
});
export const TaskStartedEventSchema = event("task.started", {
  taskId: str(),
  owner: TaskOwnerKindSchema,
  command: str(),
});
export const TaskEndedEventSchema = event("task.ended", {
  taskId: str(),
  owner: TaskOwnerKindSchema,
  status: BackgroundTaskStatusSchema,
  exitCode: opt(int()),
  durationMs: num({ minimum: 0 }),
});
export const RunEndedEventSchema = event("run.ended", {
  outcome: RunOutcomeSchema,
  by: opt(ActorSchema),
  reason: opt(str()),
  detail: opt(str()),
  preview: opt(str()),
  reportRef: opt(EntryRefSchema),
  editedCount: opt(int({ minimum: 0 })),
  durationMs: num({ minimum: 0 }),
});
export const ReportDescribedEventSchema = obj({
  ...ENVELOPE,
  type: lit("report.described"),
  ticketId: TicketIdSchema,
  run: int({ minimum: 1 }),
  conversationId: int({ minimum: 1 }),
  data: obj({ description: ReportDescriptionSchema, accepted: opt(bool()) }),
});
export const InboxCreatedEventSchema = event("inbox.created", {
  inboxId: InboxIdSchema,
  kind: InboxKindSchema,
  item: InboxItemSchema,
});
export const InboxResolvedEventSchema = event("inbox.resolved", {
  inboxId: InboxIdSchema,
  how: InboxResolutionSchema,
  item: InboxItemSchema,
});
export const RouterRunStartedEventSchema = event("router.run.started", {});
export const RouterRunEndedEventSchema = event("router.run.ended", {
  outcome: oneOf(["completed", "failed", "aborted"]),
  reason: opt(str()),
});
export const RouterNotifiedEventSchema = event("router.notified", {
  eventSeqs: arr(int({ minimum: 1 })),
});
export const TodayChangedEventSchema = event("today.changed", {
  date: TodayDateSchema,
  revision: int({ minimum: 0 }),
  nodeIds: arr(str()),
  actor: ActorSchema,
  nodeCount: int({ minimum: 0 }),
  openTodos: int({ minimum: 0 }),
  updatedAt: num(),
});
export const TicketMentionedEventSchema = event("ticket.mentioned", {
  date: TodayDateSchema,
  nodeId: str(),
});

export const EeveeEventSchema = union([
  TicketCreatedEventSchema,
  TicketEditedEventSchema,
  TicketStatusEventSchema,
  TicketSeenEventSchema,
  TicketDeletedEventSchema,
  RunQueuedEventSchema,
  RunStartedEventSchema,
  RunSteeredEventSchema,
  ProgressSetEventSchema,
  TodoCheckedEventSchema,
  TaskStartedEventSchema,
  TaskEndedEventSchema,
  RunEndedEventSchema,
  ReportDescribedEventSchema,
  InboxCreatedEventSchema,
  InboxResolvedEventSchema,
  RouterRunStartedEventSchema,
  RouterRunEndedEventSchema,
  RouterNotifiedEventSchema,
  TodayChangedEventSchema,
  TicketMentionedEventSchema,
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
  "run.queued": 1,
  "run.started": 1,
  "run.steered": 1,
  "progress.set": 1,
  "todo.checked": 1,
  "task.started": 1,
  "task.ended": 1,
  "run.ended": 1,
  "report.described": 1,
  "inbox.created": 1,
  "inbox.resolved": 1,
  "router.run.started": 1,
  "router.run.ended": 1,
  "router.notified": 1,
  "today.changed": 1,
  "ticket.mentioned": 1,
};

export const TicketRunSummarySchema = obj({
  n: int({ minimum: 1 }),
  failure: opt(RunFailureSummarySchema),
});
export type TicketRunSummary = Static<typeof TicketRunSummarySchema>;

export const TicketWorkerProgressSchema = obj({
  conversationId: int({ minimum: 1 }),
  run: int({ minimum: 1 }),
  title: WorkerTitleSchema,
  progress: opt(str()),
});
export type TicketWorkerProgress = Static<typeof TicketWorkerProgressSchema>;

export const TicketSummarySchema = obj({
  specVersion: int({ minimum: 1 }),
  id: TicketIdSchema,
  title: str({ minLength: 1 }),
  status: TicketStatusSchema,
  profile: opt(str({ minLength: 1 })),
  workerProgress: opt(arr(TicketWorkerProgressSchema)),
  preview: opt(str()),
  todos: arr(TicketTodoSchema),
  run: opt(TicketRunSummarySchema),
  acceptance: opt(TicketAcceptanceSchema),
  activeTasks: int({ minimum: 0 }),
  failedTasks: int({ minimum: 0 }),
  createdAt: num(),
  updatedAt: num(),
  revision: int({ minimum: 1 }),
  last: opt(EeveeEventSchema),
});
export type TicketSummary = Static<typeof TicketSummarySchema>;

export const TicketEventsResponseSchema = obj({
  events: arr(EeveeEventSchema),
  trimmedBefore: opt(int({ minimum: 1 })),
  more: bool(),
});
export type TicketEventsResponse = Static<typeof TicketEventsResponseSchema>;

export const EventsResetFrameSchema = obj({ reason: oneOf(["overflow", "gap", "restart"]) });
export type EventsResetFrame = Static<typeof EventsResetFrameSchema>;
