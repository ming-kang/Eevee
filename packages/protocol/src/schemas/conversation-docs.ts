import {
  arr,
  bool,
  int,
  lit,
  num,
  obj,
  oneOf,
  opt,
  type Schema,
  type Static,
  str,
  union,
  unknown,
} from "@earendil-works/pi-schema";
import {
  BackgroundTaskStatusSchema,
  InboxIdSchema,
  InboxKindSchema,
  RunOutcomeSchema,
  TaskCancelReasonSchema,
  ThinkingLevelSchema,
  TicketIdSchema,
  type UsageStatePayload,
  UsageStateSchema,
  validateWithSchema,
} from "./common.ts";

export const TextContentBlockSchema = obj(
  { type: lit("text"), text: str(), textSignature: opt(str()) },
  { open: true },
);
export type TextContentBlock = Static<typeof TextContentBlockSchema>;

export const ThinkingContentBlockSchema = obj(
  {
    type: lit("thinking"),
    thinking: str(),
    thinkingSignature: opt(str()),
    redacted: opt(bool()),
  },
  { open: true },
);
export type ThinkingContentBlock = Static<typeof ThinkingContentBlockSchema>;

export const BLOB_ID_PATTERN = "^[a-f0-9]{64}$";
export const BlobIdSchema = str({ pattern: BLOB_ID_PATTERN });

export const ImageContentBlockSchema = obj(
  {
    type: lit("image"),
    mimeType: str(),
    data: opt(str()),
    blobId: opt(BlobIdSchema),
    blobUrl: opt(str({ minLength: 1 })),
    size: opt(int({ minimum: 0 })),
  },
  { open: true },
);
export type ImageContentBlock = Static<typeof ImageContentBlockSchema>;

export const ToolCallContentBlockSchema = obj(
  {
    type: lit("toolCall"),
    id: str(),
    name: str(),
    arguments: opt(obj({}, { open: true })),
    thoughtSignature: opt(str()),
    namespace: opt(str()),
    argumentsError: opt(str()),
  },
  { open: true },
);
export type ToolCallContentBlock = Static<typeof ToolCallContentBlockSchema>;

export const ContentBlockSchema = union([
  TextContentBlockSchema,
  ThinkingContentBlockSchema,
  ImageContentBlockSchema,
  ToolCallContentBlockSchema,
]);
export type ContentBlock = Static<typeof ContentBlockSchema>;

export const LiveToolSlotStatusSchema = oneOf([
  "pending",
  "running",
  "sleeping",
  "waiting",
  "done",
]);
export type LiveToolSlotStatus = Static<typeof LiveToolSlotStatusSchema>;

export const LiveToolDiagnosticSchema = obj(
  { severity: str(), message: str(), code: opt(str()) },
  { open: true },
);
export type LiveToolDiagnostic = Static<typeof LiveToolDiagnosticSchema>;

export const ToolResultEntryDataSchema = obj(
  { diagnostics: opt(arr(LiveToolDiagnosticSchema)) },
  { open: true },
);
export type ToolResultEntryData = Static<typeof ToolResultEntryDataSchema>;

export const LiveToolSlotSchema = obj(
  {
    callId: str(),
    name: str(),
    status: LiveToolSlotStatusSchema,
    output: opt(str()),
    droppedBytes: opt(num()),
    droppedLines: opt(num()),
    details: opt(unknown()),
    diagnostics: opt(arr(LiveToolDiagnosticSchema)),
    taskId: opt(num()),
    unoffered: opt(lit(true)),
    entry: opt(num()),
  },
  { open: true },
);
export type LiveToolSlot = Static<typeof LiveToolSlotSchema>;

export const LiveNestedToolSummarySchema = obj(
  {
    isError: bool(),
    durationMs: opt(num()),
    error: opt(str()),
  },
  { open: true },
);
export type LiveNestedToolSummary = Static<typeof LiveNestedToolSummarySchema>;

export const LiveNestedToolSlotSchema = obj(
  {
    callId: str(),
    parentCallId: str(),
    parentTaskId: num(),
    taskId: num(),
    name: str(),
    status: LiveToolSlotStatusSchema,
    arguments: opt(obj({}, { open: true })),
    output: opt(str()),
    droppedBytes: opt(num()),
    droppedLines: opt(num()),
    details: opt(unknown()),
    diagnostics: opt(arr(LiveToolDiagnosticSchema)),
    summary: opt(LiveNestedToolSummarySchema),
  },
  { open: true },
);
export type LiveNestedToolSlot = Static<typeof LiveNestedToolSlotSchema>;

export const LiveRunFailureSchema = obj(
  {
    taskId: opt(num()),
    inputs: opt(arr(num())),
    reason: str(),
    detail: opt(str()),
    first: opt(num()),
  },
  { open: true },
);
export type LiveRunFailure = Static<typeof LiveRunFailureSchema>;

export const LiveDocPayloadSchema = obj(
  {
    run: opt(
      obj(
        {
          taskId: opt(num()),
          inputs: opt(arr(num())),
          turns: opt(num()),
          first: opt(num()),
        },
        { open: true },
      ),
    ),
    generation: opt(
      obj(
        {
          attempt: opt(num()),
          message: opt(
            obj(
              {
                role: opt(str()),
                content: opt(union([str(), arr(ContentBlockSchema)])),
              },
              { open: true },
            ),
          ),
          retry: opt(obj({ at: opt(num()), error: str() }, { open: true })),
          deferred: opt(obj({ pollAt: opt(num()) }, { open: true })),
        },
        { open: true },
      ),
    ),
    tools: opt(arr(LiveToolSlotSchema)),
    nestedTools: opt(arr(LiveNestedToolSlotSchema)),
    compactions: opt(arr(obj({}, { open: true }))),
    compactionFailure: opt(obj({}, { open: true })),
    runFailure: opt(LiveRunFailureSchema),
  },
  { open: true },
);
export type LiveDocPayload = Static<typeof LiveDocPayloadSchema>;

export const QueuedSubmissionInputItemSchema = obj(
  {
    id: num(),
    mode: oneOf(["steer", "followUp"]),
    content: union([str(), arr(ContentBlockSchema)]),
    entry: opt(obj({ kind: str(), data: opt(unknown()) }, { open: true })),
    onAbort: opt(lit("keep")),
  },
  { open: true },
);
export type QueuedSubmissionInputItem = Static<typeof QueuedSubmissionInputItemSchema>;

export const QueuedSubmissionWriteItemSchema = obj(
  { id: num(), mode: lit("write"), entry: obj({}, { open: true }) },
  { open: true },
);
export type QueuedSubmissionWriteItem = Static<typeof QueuedSubmissionWriteItemSchema>;

export const QueuedSubmissionItemSchema = union([
  QueuedSubmissionInputItemSchema,
  QueuedSubmissionWriteItemSchema,
]);
export type QueuedSubmissionItem = Static<typeof QueuedSubmissionItemSchema>;

export const SubmissionQueuePayloadSchema = obj(
  { items: opt(arr(QueuedSubmissionItemSchema)) },
  { open: true },
);
export type SubmissionQueuePayload = Static<typeof SubmissionQueuePayloadSchema>;

export const AgentDocPayloadSchema = obj(
  {
    model: opt(obj({ provider: str({ minLength: 1 }), modelId: str({ minLength: 1 }) })),
    thinkingLevel: opt(ThinkingLevelSchema),
    extensions: opt(
      union([arr(str()), obj({ add: opt(arr(str())), remove: opt(arr(str())) }, { open: true })]),
    ),
    tools: opt(union([arr(str()), obj({ remove: arr(str()) }, { open: true })])),
    modelTools: opt(
      union([arr(str()), obj({ remove: opt(arr(str())), add: opt(arr(str())) }, { open: true })]),
    ),
    instructions: opt(str()),
    cwd: opt(str()),
    maxTurns: opt(int({ minimum: 1 })),
    compaction: opt(obj({}, { open: true })),
  },
  { open: true },
);
export type AgentDocPayload = Static<typeof AgentDocPayloadSchema>;

export const TicketReportNoticeDataSchema = obj({
  type: lit("ticket_report"),
  ticketId: TicketIdSchema,
  run: int({ minimum: 1 }),
  status: RunOutcomeSchema,
  specVersion: opt(int({ minimum: 1 })),
  currentSpecVersion: opt(int({ minimum: 1 })),
  conversationId: int({ minimum: 1 }),
  answerEntryId: opt(int({ minimum: 1 })),
  title: opt(str()),
  editedPaths: opt(arr(str())),
});
export type TicketReportNoticeData = Static<typeof TicketReportNoticeDataSchema>;

export const InboxAnsweredNoticeDataSchema = obj(
  {
    type: lit("inbox_answered"),
    inboxId: InboxIdSchema,
    ticketId: opt(TicketIdSchema),
    kind: InboxKindSchema,
    answers: opt(arr(str())),
    response: opt(str()),
    questions: opt(arr(str())),
    subject: opt(str()),
  },
  { open: true },
);
export type InboxAnsweredNoticeData = Static<typeof InboxAnsweredNoticeDataSchema>;

export const InboxDismissedNoticeDataSchema = obj(
  {
    type: lit("inbox_dismissed"),
    inboxId: InboxIdSchema,
    ticketId: opt(TicketIdSchema),
    kind: InboxKindSchema,
    questions: opt(arr(str())),
    subject: opt(str()),
  },
  { open: true },
);
export type InboxDismissedNoticeData = Static<typeof InboxDismissedNoticeDataSchema>;

export const REPLY_RECOVERY_ENTRY_KIND = "eevee.reply-recovery";
export const ROUTER_MESSAGE_PREFIX = "[Router]\n";
export const workerMessagePrefix = (ticketId: string, conversationId: number, run: number) =>
  `Worker ${conversationId} on Ticket ${ticketId} (run ${run}):\n\n`;

export const NoticeDataSchema = union([
  TicketReportNoticeDataSchema,
  obj({
    type: lit("ticket_message"),
    ticketId: TicketIdSchema,
    conversationId: int({ minimum: 1 }),
    run: int({ minimum: 1 }),
  }),
  obj({ type: lit("ticket_reports"), reports: arr(TicketReportNoticeDataSchema) }),
  InboxAnsweredNoticeDataSchema,
  InboxDismissedNoticeDataSchema,
]);
export type NoticeData = Static<typeof NoticeDataSchema>;

export const TaskNotificationDataSchema = obj(
  {
    taskId: str({ minLength: 1 }),
    status: BackgroundTaskStatusSchema,
    command: str(),
    pid: opt(int({ minimum: 1 })),
    logPath: opt(str()),
    logBytes: opt(int({ minimum: 0 })),
    exitCode: opt(int()),
    error: opt(str()),
    cancelReason: opt(TaskCancelReasonSchema),
  },
  { open: true },
);
export type TaskNotificationData = Static<typeof TaskNotificationDataSchema>;

export function parseOptionalWithSchema<S extends Schema>(
  schema: S,
  raw: unknown,
): Static<S> | undefined {
  const result = validateWithSchema(schema, raw);
  return result.ok ? result.value : undefined;
}

export function parseLiveDocPayload(raw: unknown): LiveDocPayload | undefined {
  return parseOptionalWithSchema(LiveDocPayloadSchema, raw);
}

export function parseSubmissionQueuePayload(raw: unknown): SubmissionQueuePayload | undefined {
  return parseOptionalWithSchema(SubmissionQueuePayloadSchema, raw);
}

export function parseAgentDocPayload(raw: unknown): AgentDocPayload | undefined {
  return parseOptionalWithSchema(AgentDocPayloadSchema, raw);
}

export function parseUsageDocPayload(raw: unknown): UsageStatePayload | undefined {
  return parseOptionalWithSchema(UsageStateSchema, raw);
}

export function parseNoticeData(raw: unknown): NoticeData | undefined {
  return parseOptionalWithSchema(NoticeDataSchema, raw);
}

export function parseTaskNotificationData(raw: unknown): TaskNotificationData | undefined {
  return parseOptionalWithSchema(TaskNotificationDataSchema, raw);
}

export function parseToolResultDiagnostics(
  raw: unknown,
): readonly LiveToolDiagnostic[] | undefined {
  const parsed = parseOptionalWithSchema(ToolResultEntryDataSchema, raw);
  return parsed?.diagnostics && parsed.diagnostics.length > 0 ? parsed.diagnostics : undefined;
}
