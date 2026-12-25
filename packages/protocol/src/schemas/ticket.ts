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
  BackgroundTaskId,
  BackgroundTaskStatusSchema,
  ModelChoiceSchema,
  RunFailureSummarySchema,
  TicketId,
  WorkerId,
  WorkerTitleSchema,
} from "./common.ts";

export const TICKET_TITLE_CHARS = 200;
export const TicketTitleSchema = str({ minLength: 1, maxLength: TICKET_TITLE_CHARS });

const TicketMentionSchema = obj({
  entryId: int({ minimum: 1 }),
  conversationId: int({ minimum: 1 }),
  key: str({ minLength: 1 }),
  role: oneOf(["user", "assistant"]),
  excerpt: str(),
  at: opt(num()),
});
export type TicketMention = Static<typeof TicketMentionSchema>;
export const TicketMentionsResponseSchema = obj({
  mentions: arr(TicketMentionSchema),
  more: bool(),
  nextBefore: opt(int({ minimum: 1 })),
});
export type TicketMentionsResponse = Static<typeof TicketMentionsResponseSchema>;

export const WorkerResultSchema = obj({
  text: opt(str()),
  editedPaths: arr(str()),
});
export type WorkerResult = Static<typeof WorkerResultSchema>;

export const TicketWorkerReplySchema = obj({
  entryId: int({ minimum: 1 }),
  summary: opt(str()),
});
export type TicketWorkerReply = Static<typeof TicketWorkerReplySchema>;

export const TicketWorkerActivitySchema = oneOf(["running", "idle", "closed"]);
export type TicketWorkerActivity = Static<typeof TicketWorkerActivitySchema>;

export const TicketWorkerSchema = obj({
  id: WorkerId.schema,
  title: WorkerTitleSchema,
  cwd: str({ minLength: 1 }),
  model: opt(ModelChoiceSchema),
  profile: opt(str()),
  closedAt: opt(num()),
  activity: TicketWorkerActivitySchema,
  reply: opt(TicketWorkerReplySchema),
  failure: opt(RunFailureSummarySchema),
  startedAt: num(),
});
export type TicketWorker = Static<typeof TicketWorkerSchema>;

export const TicketSchema = obj({
  id: TicketId.schema,
  content: str(),
  profile: opt(str({ minLength: 1 })),
  closedAt: opt(num()),
  workers: arr(TicketWorkerSchema),
  activeTasks: int({ minimum: 0 }),
  failedTasks: int({ minimum: 0 }),
  createdAt: num(),
  updatedAt: num(),
});
export type Ticket = Static<typeof TicketSchema>;

export const TicketTextEditRequestSchema = obj({
  oldText: str({ minLength: 1 }),
  newText: str(),
});
export type TicketTextEditRequest = Static<typeof TicketTextEditRequestSchema>;

export function ticketTitle(content: string): string {
  const lines = content.split(/\r?\n/);
  let title = "";
  for (const line of lines) {
    const match = /^#{1,6}\s+(.+)$/.exec(line);
    const candidate = match?.[1]?.trim() ?? "";
    if (candidate) {
      title = candidate;
      break;
    }
  }
  if (!title) {
    for (const line of lines) {
      const candidate = line
        .trim()
        .replace(/^#+\s*/, "")
        .trim();
      if (candidate) {
        title = candidate;
        break;
      }
    }
  }
  return Array.from(title).slice(0, TICKET_TITLE_CHARS).join("");
}

export function isClosedTicket(ticket: { readonly closedAt?: number }): boolean {
  return ticket.closedAt !== undefined;
}

const TODO_LINE = /^[ \t]*(?:[-*+]|\d+\.)\s+\[([ xX])\](?:\s|$)/gm;

export function ticketTodoProgress(content: string): { total: number; completed: number } {
  let total = 0;
  let completed = 0;
  for (const match of content.matchAll(TODO_LINE)) {
    total += 1;
    if (match[1] === "x" || match[1] === "X") completed += 1;
  }
  return { total, completed };
}

export const WorkerTicketResponseSchema = obj({ ticketId: TicketId.schema });
export type WorkerTicketResponse = Static<typeof WorkerTicketResponseSchema>;

export const SendTicketResponseSchema = obj({
  ticket: TicketSchema,
  workerId: WorkerId.schema,
});
export type SendTicketResponse = Static<typeof SendTicketResponseSchema>;

export const TicketResponseSchema = obj({ ticket: TicketSchema });
export type TicketResponse = Static<typeof TicketResponseSchema>;

export const WorkerActiveTaskSchema = obj({
  id: BackgroundTaskId.schema,
  status: BackgroundTaskStatusSchema,
  command: str(),
  workerId: opt(WorkerId.schema),
});
export type WorkerActiveTask = Static<typeof WorkerActiveTaskSchema>;

export const CloseWorkerRequestSchema = obj({ stopTasks: opt(bool()) });
export type CloseWorkerRequest = Static<typeof CloseWorkerRequestSchema>;

const ClosedTicketResultSchema = obj({ closed: lit(true), ticket: TicketSchema });
const RefusedTasksResultSchema = obj({
  closed: lit(false),
  reason: oneOf(["background_tasks_active"]),
  tasks: arr(WorkerActiveTaskSchema),
  ticket: TicketSchema,
});

export const CloseWorkerResponseSchema = union([
  ClosedTicketResultSchema,
  RefusedTasksResultSchema,
]);
export type CloseWorkerResponse = Static<typeof CloseWorkerResponseSchema>;

export const CloseTicketCascadeResponseSchema = CloseWorkerResponseSchema;
export type CloseTicketCascadeResponse = CloseWorkerResponse;
export const DeleteTicketResponseSchema = obj({ ok: lit(true), id: TicketId.schema });
export type DeleteTicketResponse = Static<typeof DeleteTicketResponseSchema>;
