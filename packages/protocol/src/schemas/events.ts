import { arr, bool, int, num, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-schema";
import { RunFailureSummarySchema, TicketId, WorkerId, WorkerTitleSchema } from "./common.ts";
import { TicketRevisionSchema } from "./ticket.ts";

export const TICKET_PREVIEW_CHARS = 200;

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
  revision: TicketRevisionSchema,
  contentUpdatedAt: num(),
  closedAt: opt(num()),
  activity: opt(oneOf(["running", "idle"])),
  runningWorkerCount: opt(int({ minimum: 0 })),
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

export const EventsResetFrameSchema = obj({
  reason: oneOf(["overflow", "gap", "restart", "too_large"]),
  bytes: opt(int({ minimum: 0 })),
  limit: opt(int({ minimum: 1 })),
});
export type EventsResetFrame = Static<typeof EventsResetFrameSchema>;
