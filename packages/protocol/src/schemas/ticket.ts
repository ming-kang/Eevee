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
  EntryRefSchema,
  ModelChoiceSchema,
  RunFailureSummarySchema,
  RunOutcomeSchema,
  TicketId,
  TodoId,
  WorkerHistorySchema,
  WorkerId,
  WorkerTitleSchema,
} from "./common.ts";

const TICKET_STATUSES = [
  "draft",
  "running",
  "stopping",
  "review",
  "blocked",
  "stopped",
  "failed",
  "done",
] as const;
export const TicketStatusSchema = oneOf(TICKET_STATUSES);
export type TicketStatus = Static<typeof TicketStatusSchema>;

export const TicketTodoSchema = obj({
  id: TodoId.schema,
  text: str({ minLength: 1 }),
  done: bool(),
});
export type TicketTodo = Static<typeof TicketTodoSchema>;

export const TicketTodoInputSchema = obj({
  id: opt(TodoId.schema),
  text: opt(str({ minLength: 1 })),
  done: opt(bool()),
  remove: opt(bool()),
});
export type TicketTodoInput = Static<typeof TicketTodoInputSchema>;

export const MAX_ACCEPTANCE_REPORTS = 100;

const artifactFields = {
  title: str({ minLength: 1, maxLength: 160, pattern: "^.*\\S.*$" }),
  detail: opt(str({ maxLength: 2000 })),
  path: opt(
    str({
      minLength: 1,
      maxLength: 1024,
      description:
        "Path relative to your working directory, or an absolute path inside a workspace.",
    }),
  ),
  line: opt(int({ minimum: 1 })),
  href: opt(str({ pattern: "^https?://[^\\s]+$", maxLength: 2048 })),
  workerId: opt(WorkerId.schema),
};
export const ArtifactInputsSchema = arr(obj(artifactFields), {
  maxItems: 50,
  description:
    "Optional files, links, document locations or findings worth opening from the conversation.",
});
const TicketArtifactSchema = obj({
  ...artifactFields,
  workspace: opt(
    str({ minLength: 1, description: "Workspace root that held the file when delivered." }),
  ),
});
export type TicketArtifact = Static<typeof TicketArtifactSchema>;

const evidence = {
  reportWorkers: arr(WorkerId.schema, {
    maxItems: MAX_ACCEPTANCE_REPORTS,
    description: "Workers whose saved reports support the delivery.",
  }),
  conclusion: opt(str({ maxLength: 500, description: "Optional brief outcome for the user." })),
};
const TicketAcceptanceInputSchema = obj(
  {
    ...evidence,
    artifacts: opt(ArtifactInputsSchema),
  },
  {
    description: "With status=done: provide a conclusion or cite the reports you verified.",
  },
);
export type TicketAcceptanceInput = Static<typeof TicketAcceptanceInputSchema>;
export const TicketAcceptanceSchema = obj({
  ...evidence,
  artifacts: opt(arr(TicketArtifactSchema)),
  revision: int({ minimum: 1 }),
  specVersion: int({ minimum: 1 }),
  by: lit("router"),
  at: num(),
});
export type TicketAcceptance = Static<typeof TicketAcceptanceSchema>;
export const TicketAcceptancesResponseSchema = obj({
  acceptances: arr(TicketAcceptanceSchema),
  more: bool(),
});
export type TicketAcceptancesResponse = Static<typeof TicketAcceptancesResponseSchema>;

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

export const REPORT_DESCRIPTION_CHARS = 280;
export const ReportDescriptionSchema = str({
  maxLength: REPORT_DESCRIPTION_CHARS,
  minLength: 1,
  pattern: "^.*\\S.*$",
  description: "Short single-line report description, up to 280 characters.",
});

const ticketResultSummaryFields = {
  dispatchNo: int({ minimum: 1 }),
  workerId: WorkerId.schema,
  at: num(),
  outcome: RunOutcomeSchema,
  specVersion: opt(int({ minimum: 1 })),
  entryRef: opt(EntryRefSchema),
  preview: opt(str()),
  description: opt(ReportDescriptionSchema),
  workerTitle: opt(WorkerTitleSchema),
  failure: opt(RunFailureSummarySchema),
  editedCount: int({ minimum: 0 }),
};
export const TicketResultSummarySchema = obj(ticketResultSummaryFields);
export type TicketResultSummary = Static<typeof TicketResultSummarySchema>;

export function isReport(row: Pick<TicketResultSummary, "description" | "entryRef" | "outcome">) {
  return row.outcome === "review" && !!row.entryRef && row.description !== undefined;
}

export const TicketResultSchema = obj({
  ...ticketResultSummaryFields,
  text: opt(str()),
  editedPaths: arr(str()),
});
export type TicketResult = Static<typeof TicketResultSchema>;

export const TicketResultsResponseSchema = obj({
  results: arr(TicketResultSummarySchema),
  more: bool(),
});
export type TicketResultsResponse = Static<typeof TicketResultsResponseSchema>;

export const TicketResultResponseSchema = obj({ result: TicketResultSchema });
export type TicketResultResponse = Static<typeof TicketResultResponseSchema>;

export const TicketWorkerSchema = obj({
  dispatchNo: int({ minimum: 1 }),
  id: WorkerId.schema,
  cwd: str({ minLength: 1 }),
  model: opt(ModelChoiceSchema),
  profile: opt(str()),
  failure: opt(RunFailureSummarySchema),
  startedAt: num(),
  updatedAt: num(),
  title: WorkerTitleSchema,
  history: opt(WorkerHistorySchema),
  continues: opt(WorkerId.schema),
  phase: opt(oneOf(["queued", "waiting"])),
  progress: opt(str()),
  replySpecVersion: opt(int({ minimum: 1 })),
  replySummary: opt(str()),
  status: oneOf(["running", "stopping", "review", "blocked", "reported", "failed", "stopped"]),
});
export type TicketWorker = Static<typeof TicketWorkerSchema>;

const ticketContentFields = {
  title: str({ minLength: 1 }),
  body: str(),
  todos: arr(TicketTodoSchema),
};
export const TicketContentSchema = obj({
  ...ticketContentFields,
  progress: opt(str()),
  reportIndex: opt(TicketResultsResponseSchema),
});
export type TicketContent = Static<typeof TicketContentSchema>;

export const TicketSchema = obj({
  id: TicketId.schema,
  ...ticketContentFields,
  specVersion: int({ minimum: 1 }),
  profile: opt(str({ minLength: 1 })),
  status: TicketStatusSchema,
  aside: opt(lit(true)),
  acceptance: opt(TicketAcceptanceSchema),
  closedThrough: opt(int({ minimum: 1 })),
  workers: arr(TicketWorkerSchema),
  activeTasks: int({ minimum: 0 }),
  failedTasks: int({ minimum: 0 }),
  createdAt: num(),
  updatedAt: num(),
  revision: int({ minimum: 1 }),
});
export type Ticket = Static<typeof TicketSchema>;

export function isClosedTicket(ticket: Pick<Ticket, "status">) {
  return ticket.status === "done" || ticket.status === "stopped";
}

export function isStuckTicket(ticket: Pick<Ticket, "status">) {
  return ticket.status === "failed" || ticket.status === "blocked";
}

export function isWaitingTicket(ticket: Pick<Ticket, "status" | "aside">) {
  return isStuckTicket(ticket) && !ticket.aside;
}

export function currentWorkers<T extends TicketWorker>(ticket: {
  readonly workers: readonly T[];
  readonly closedThrough?: number;
}): T[] {
  const continued = new Set(ticket.workers.map((worker) => worker.continues));
  return ticket.workers.filter(
    ({ id, dispatchNo }) => dispatchNo > (ticket.closedThrough ?? 0) && !continued.has(id),
  );
}

export function stuckWorkers(ticket: Ticket): TicketWorker[] {
  if (!isStuckTicket(ticket)) return [];
  return currentWorkers(ticket).filter(({ status }) => status === ticket.status);
}

export function repliedWorkers(ticket: Ticket): TicketWorker[] {
  if (ticket.status !== "review") return [];
  return currentWorkers(ticket).filter(
    ({ status }) => status === "review" || status === "reported",
  );
}

const CreateTicketRequestSchema = obj({
  title: str({ minLength: 1 }),
  body: opt(str()),
  todos: opt(arr(TicketTodoInputSchema)),
  profile: opt(str({ minLength: 1 })),
});
export type CreateTicketRequest = Static<typeof CreateTicketRequestSchema>;

const ticketEditFields = {
  title: opt(str({ minLength: 1 })),
  body: opt(str()),
  todos: opt(arr(TicketTodoInputSchema)),
  profile: opt(nullable(str())),
};
const TicketEditSchema = obj(ticketEditFields);
export type TicketEdit = Static<typeof TicketEditSchema>;

const CompleteTicketRequestSchema = obj({
  status: lit("done"),
  acceptance: TicketAcceptanceInputSchema,
});
export type CompleteTicketRequest = Static<typeof CompleteTicketRequestSchema>;

const stopFields = { status: lit("stopped"), expectedRevision: opt(int({ minimum: 1 })) };
export const StopTicketRequestSchema = union([
  obj({ ...stopFields, allWorkers: lit(true) }),
  obj({ ...stopFields, workerId: WorkerId.schema }),
]);
export type StopTicketRequest = Static<typeof StopTicketRequestSchema>;

export const SetTicketAsideRequestSchema = obj({ aside: bool() });
export type SetTicketAsideRequest = Static<typeof SetTicketAsideRequestSchema>;

export const UpdateTicketRequestSchema = union([
  TicketEditSchema,
  CompleteTicketRequestSchema,
  obj({ status: lit("draft"), ...ticketEditFields }),
  StopTicketRequestSchema,
]);
export type UpdateTicketRequest = Static<typeof UpdateTicketRequestSchema>;

export const WorkerTicketResponseSchema = obj({ ticketId: TicketId.schema });
export type WorkerTicketResponse = Static<typeof WorkerTicketResponseSchema>;

export const SendTicketResponseSchema = obj({
  ticket: TicketSchema,
  workerId: WorkerId.schema,
  dispatchNo: int({ minimum: 1 }),
});
export type SendTicketResponse = Static<typeof SendTicketResponseSchema>;

export const TicketResponseSchema = obj({ ticket: TicketSchema });
export type TicketResponse = Static<typeof TicketResponseSchema>;
export const DeleteTicketResponseSchema = obj({ ok: lit(true), id: TicketId.schema });
export type DeleteTicketResponse = Static<typeof DeleteTicketResponseSchema>;
