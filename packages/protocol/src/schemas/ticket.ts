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
import { clipCodePoints, parseTicketMarkdown } from "../ticket-markdown.ts";
import {
  BackgroundTaskId,
  BackgroundTaskStatusSchema,
  ModelChoiceSchema,
  RunFailureSummarySchema,
  TicketId,
  WorkerId,
  WorkerProfileSchema,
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

export const TicketWorkerActivitySchema = oneOf(["queued", "running", "idle", "closed"]);
export type TicketWorkerActivity = Static<typeof TicketWorkerActivitySchema>;

export const TicketWorkerSchema = obj({
  id: WorkerId.schema,
  title: WorkerTitleSchema,
  cwd: str({ minLength: 1 }),
  model: opt(ModelChoiceSchema),
  profile: opt(WorkerProfileSchema),
  closedAt: opt(num()),
  activity: TicketWorkerActivitySchema,
  reply: opt(TicketWorkerReplySchema),
  lastMessage: opt(
    obj({
      role: oneOf(["router", "worker"]),
      order: int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
      preview: str({ maxLength: 160 }),
    }),
  ),
  failure: opt(RunFailureSummarySchema),
  startedAt: num(),
});
export type TicketWorker = Static<typeof TicketWorkerSchema>;

export const TicketRevisionSchema = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });

export const TicketSchema = obj({
  id: TicketId.schema,
  content: str(),
  revision: TicketRevisionSchema,
  contentUpdatedAt: num(),
  closedAt: opt(num()),
  workers: arr(TicketWorkerSchema),
  activeTasks: int({ minimum: 0 }),
  failedTasks: int({ minimum: 0 }),
  createdAt: num(),
  updatedAt: num(),
});
export type Ticket = Static<typeof TicketSchema>;

export const TicketMutationRequestSchema = obj({
  revision: TicketRevisionSchema,
  requestId: str({ pattern: "^[A-Za-z0-9._:-]{1,128}$" }),
});
export type TicketMutationRequest = Static<typeof TicketMutationRequestSchema>;

export const TicketEditsSchema = arr(
  obj({
    oldText: str({ minLength: 1, description: "Unique exact match in current Markdown." }),
    newText: str({ description: "Replacement Markdown." }),
  }),
  { minItems: 1, description: "Non-overlapping replacements on one base revision." },
);
export const TicketGuidanceSchema = arr(
  obj({
    workerId: { ...WorkerId.schema, description: "Worker on this Ticket." },
    message: str({ pattern: "\\S", description: "Instruction for this Worker only." }),
  }),
  { minItems: 1, description: "Guidance queued only with a content-changing edit." },
);
export const TicketTextEditRequestSchema = obj({
  revision: TicketRevisionSchema,
  edits: TicketEditsSchema,
  guidance: opt(TicketGuidanceSchema),
});
export type TicketTextEditRequest = Static<typeof TicketTextEditRequestSchema>;

export function ticketTitle(content: string): string {
  return clipCodePoints(parseTicketMarkdown(content).title, TICKET_TITLE_CHARS);
}

export function isClosedTicket(ticket: { readonly closedAt?: number }): boolean {
  return ticket.closedAt !== undefined;
}

export function ticketTodoProgress(content: string): { total: number; completed: number } {
  const { total, completed } = parseTicketMarkdown(content).todoProgress;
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

export const DeleteTicketResponseSchema = obj({ ok: lit(true), id: TicketId.schema });
export type DeleteTicketResponse = Static<typeof DeleteTicketResponseSchema>;
