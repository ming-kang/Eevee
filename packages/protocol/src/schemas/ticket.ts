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
} from "@earendil-works/pi-schema";
import {
  ActorSchema,
  EntryRefSchema,
  ModelChoiceSchema,
  RunFailureSummarySchema,
  RunOutcomeSchema,
  TicketIdSchema,
  WorkerHistorySchema,
  WorkerTitleSchema,
} from "./common.ts";

export { type TicketId, TicketIdSchema } from "./common.ts";

export const TICKET_STATUSES = [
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

export const TicketCloseStatusSchema = oneOf(["stopped", "done"]);
export type TicketCloseStatus = Static<typeof TicketCloseStatusSchema>;

export const TicketTodoIdSchema = str({ pattern: "^t[1-9][0-9]*$" });
export type TicketTodoId = Static<typeof TicketTodoIdSchema>;

export const TicketTodoSchema = obj({
  id: TicketTodoIdSchema,
  text: str({ minLength: 1 }),
  done: bool(),
});
export type TicketTodo = Static<typeof TicketTodoSchema>;

export const TicketTodoInputSchema = obj({
  id: opt(TicketTodoIdSchema),
  text: str({ minLength: 1 }),
  done: opt(bool()),
});
export type TicketTodoInput = Static<typeof TicketTodoInputSchema>;

export const MAX_ACCEPTANCE_RUNS = 100;
const evidence = {
  runs: arr(int({ minimum: 1 }), {
    minItems: 1,
    maxItems: MAX_ACCEPTANCE_RUNS,
    description: "The review reports used to verify this entire Ticket, by run number.",
  }),
  conclusion: opt(str({ maxLength: 500, description: "Optional brief outcome for the user." })),
};
export const TicketAcceptanceInputSchema = obj(
  {
    ...evidence,
    rechecked: opt(
      bool({
        description:
          "Set true only after verifying older reports against the current requirements.",
      }),
    ),
  },
  {
    description:
      "With status=done: select the reports you verified, not just the most recent dispatch.",
  },
);
export type TicketAcceptanceInput = Static<typeof TicketAcceptanceInputSchema>;
export const TicketAcceptanceSchema = obj({
  ...evidence,
  revision: int({ minimum: 1 }),
  specVersion: int({ minimum: 1 }),
  by: ActorSchema,
  at: num(),
});
export type TicketAcceptance = Static<typeof TicketAcceptanceSchema>;
export const TicketAcceptancesResponseSchema = obj({
  acceptances: arr(TicketAcceptanceSchema),
  more: bool(),
});
export type TicketAcceptancesResponse = Static<typeof TicketAcceptancesResponseSchema>;

export const TicketReportSchema = obj({
  specVersion: int({ minimum: 1 }),
  text: str(),
  editedPaths: arr(str()),
  entryRef: EntryRefSchema,
  at: num(),
});
export type TicketReport = Static<typeof TicketReportSchema>;

export const REPORT_DESCRIPTION_CHARS = 280;
export const ReportDescriptionSchema = str({
  maxLength: REPORT_DESCRIPTION_CHARS,
  minLength: 1,
  pattern: "^.*\\S.*$",
  description: "Short single-line report description, up to 280 characters.",
});
export type ReportDescription = Static<typeof ReportDescriptionSchema>;

const ticketResultSummaryFields = {
  run: int({ minimum: 1 }),
  conversationId: int({ minimum: 1 }),
  at: num(),
  outcome: RunOutcomeSchema,
  specVersion: opt(int({ minimum: 1 })),
  entryRef: opt(EntryRefSchema),
  reportId: opt(str({ pattern: "^R-[0-9]{5,}$" })),
  preview: opt(str()),
  description: opt(ReportDescriptionSchema),
  accepted: opt(bool()),
  workerTitle: opt(WorkerTitleSchema),
  failure: opt(RunFailureSummarySchema),
  editedCount: int({ minimum: 0 }),
};
export const TicketResultSummarySchema = obj(ticketResultSummaryFields);
export type TicketResultSummary = Static<typeof TicketResultSummarySchema>;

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

const ticketRunFields = {
  n: int({ minimum: 1 }),
  conversationId: int({ minimum: 1 }),
  cwd: str({ minLength: 1 }),
  model: opt(ModelChoiceSchema),
  profile: opt(str()),
  failure: opt(RunFailureSummarySchema),
  startedAt: num(),
  updatedAt: num(),
};
export const TicketRunSchema = obj(ticketRunFields);
export type TicketRun = Static<typeof TicketRunSchema>;

export const TicketWorkerSchema = obj({
  ...ticketRunFields,
  title: WorkerTitleSchema,
  history: opt(WorkerHistorySchema),
  progress: opt(str()),
  reportSpecVersion: opt(int({ minimum: 1 })),
  status: oneOf(["running", "stopping", "review", "blocked", "failed", "stopped"]),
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
  id: TicketIdSchema,
  ...ticketContentFields,
  specVersion: int({ minimum: 1 }),
  profile: opt(str({ minLength: 1 })),
  status: TicketStatusSchema,
  report: opt(TicketReportSchema),
  acceptance: opt(TicketAcceptanceSchema),
  closedThrough: opt(int({ minimum: 1 })),
  run: opt(TicketRunSchema),
  workers: arr(TicketWorkerSchema),
  activeTasks: int({ minimum: 0 }),
  failedTasks: int({ minimum: 0 }),
  createdAt: num(),
  updatedAt: num(),
  revision: int({ minimum: 1 }),
});
export type Ticket = Static<typeof TicketSchema>;

export const CreateTicketRequestSchema = obj({
  title: str({ minLength: 1 }),
  body: opt(str()),
  todos: opt(arr(TicketTodoInputSchema)),
  profile: opt(str({ minLength: 1 })),
});
export type CreateTicketRequest = Static<typeof CreateTicketRequestSchema>;

export const UpdateTicketRequestSchema = obj({
  title: opt(str({ minLength: 1 })),
  body: opt(str()),
  todos: opt(arr(TicketTodoInputSchema)),
  check: opt(arr(TicketTodoIdSchema)),
  uncheck: opt(arr(TicketTodoIdSchema)),
  profile: opt(nullable(str())),
  status: opt(TicketCloseStatusSchema),
  acceptance: opt(TicketAcceptanceInputSchema),
  conversationId: opt(int({ minimum: 1 })),
  run: opt(int({ minimum: 1 })),
  allWorkers: opt(lit(true)),
  expectedRevision: opt(int({ minimum: 1 })),
});
export type UpdateTicketRequest = Static<typeof UpdateTicketRequestSchema>;

export { type SendTicketRequest, SendTicketRequestSchema } from "./conversation.ts";

export const SendTicketResponseSchema = obj({
  ticket: TicketSchema,
  conversationId: int({ minimum: 1 }),
  run: int({ minimum: 1 }),
  reportId: opt(str({ pattern: "^R-[0-9]{5,}$" })),
});
export type SendTicketResponse = Static<typeof SendTicketResponseSchema>;

export const TicketResponseSchema = obj({ ticket: TicketSchema });
export type TicketResponse = Static<typeof TicketResponseSchema>;
export const ListTicketsResponseSchema = obj({ tickets: arr(TicketSchema) });
export type ListTicketsResponse = Static<typeof ListTicketsResponseSchema>;
export const DeleteTicketResponseSchema = obj({ ok: lit(true), id: TicketIdSchema });
export type DeleteTicketResponse = Static<typeof DeleteTicketResponseSchema>;
