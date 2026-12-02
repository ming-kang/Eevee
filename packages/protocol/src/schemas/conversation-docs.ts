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

export const ImageContentBlockSchema = obj(
  { type: lit("image"), data: str(), mimeType: str() },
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

export const ConversationInboxInputItemSchema = obj(
  {
    id: num(),
    mode: oneOf(["steer", "followUp"]),
    content: union([str(), arr(ContentBlockSchema)]),
    entry: opt(obj({ kind: str(), data: opt(unknown()) }, { open: true })),
    onAbort: opt(lit("keep")),
  },
  { open: true },
);
export type ConversationInboxInputItem = Static<typeof ConversationInboxInputItemSchema>;

export const ConversationInboxWriteItemSchema = obj(
  { id: num(), mode: lit("write"), entry: obj({}, { open: true }) },
  { open: true },
);
export type ConversationInboxWriteItem = Static<typeof ConversationInboxWriteItemSchema>;

export const ConversationInboxItemSchema = union([
  ConversationInboxInputItemSchema,
  ConversationInboxWriteItemSchema,
]);
export type ConversationInboxItem = Static<typeof ConversationInboxItemSchema>;

export const ConversationInboxDocPayloadSchema = obj(
  { items: opt(arr(ConversationInboxItemSchema)) },
  { open: true },
);
export type ConversationInboxDocPayload = Static<typeof ConversationInboxDocPayloadSchema>;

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

export const HandoffNoticeDataSchema = obj(
  {
    type: lit("handoff"),
    ticketId: TicketIdSchema,
    ticketTitle: str(),
    epoch: int({ minimum: 1 }),
    conversationId: int({ minimum: 1 }),
    answerEntryId: int({ minimum: 1 }),
  },
  { open: true },
);
export type HandoffNoticeData = Static<typeof HandoffNoticeDataSchema>;

export const ExecutionFailedNoticeDataSchema = obj(
  {
    type: lit("execution_failed"),
    ticketId: TicketIdSchema,
    ticketTitle: str(),
    epoch: int({ minimum: 1 }),
    taskId: opt(int({ minimum: 1 })),
    reason: str(),
    detail: opt(str()),
  },
  { open: true },
);
export type ExecutionFailedNoticeData = Static<typeof ExecutionFailedNoticeDataSchema>;

export const TicketUpdatedNoticeDataSchema = obj(
  {
    type: lit("ticket_updated"),
    ticketId: TicketIdSchema,
    title: str(),
    revision: int({ minimum: 1 }),
  },
  { open: true },
);
export type TicketUpdatedNoticeData = Static<typeof TicketUpdatedNoticeDataSchema>;

export const InboxAnsweredNoticeDataSchema = obj(
  {
    type: lit("inbox_answered"),
    inboxId: InboxIdSchema,
    ticketId: opt(TicketIdSchema),
    kind: InboxKindSchema,
    answers: opt(arr(str())),
    response: opt(str()),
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
  },
  { open: true },
);
export type InboxDismissedNoticeData = Static<typeof InboxDismissedNoticeDataSchema>;

export const NoticeDataSchema = union([
  HandoffNoticeDataSchema,
  ExecutionFailedNoticeDataSchema,
  TicketUpdatedNoticeDataSchema,
  InboxAnsweredNoticeDataSchema,
  InboxDismissedNoticeDataSchema,
]);
export type NoticeData = Static<typeof NoticeDataSchema>;

export const TaskNotificationDataSchema = obj(
  {
    taskId: str({ minLength: 1 }),
    status: BackgroundTaskStatusSchema,
    command: str(),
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

export function parseConversationInboxDocPayload(
  raw: unknown,
): ConversationInboxDocPayload | undefined {
  return parseOptionalWithSchema(ConversationInboxDocPayloadSchema, raw);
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
