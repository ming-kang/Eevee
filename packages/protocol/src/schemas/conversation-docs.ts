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
  InboxIdSchema,
  RunOutcomeSchema,
  ThinkingLevelSchema,
  TicketIdSchema,
  type UsageStatePayload,
  UsageStateSchema,
  validateWithSchema,
} from "./common.ts";

const TextContentBlockSchema = obj(
  { type: lit("text"), text: str(), textSignature: opt(str()) },
  { open: true },
);

const ThinkingContentBlockSchema = obj(
  {
    type: lit("thinking"),
    thinking: str(),
    thinkingSignature: opt(str()),
    redacted: opt(bool()),
  },
  { open: true },
);

export const BLOB_ID_PATTERN = "^[a-f0-9]{64}$";
const BlobIdSchema = str({ pattern: BLOB_ID_PATTERN });

const ImageContentBlockSchema = obj(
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

const ToolCallContentBlockSchema = obj(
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

const ContentBlockSchema = union([
  TextContentBlockSchema,
  ThinkingContentBlockSchema,
  ImageContentBlockSchema,
  ToolCallContentBlockSchema,
]);

const LiveToolSlotStatusSchema = oneOf(["pending", "running", "sleeping", "waiting", "done"]);

const LiveToolDiagnosticSchema = obj(
  { severity: str(), message: str(), code: opt(str()) },
  { open: true },
);

const LiveToolSlotSchema = obj(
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

const LiveNestedToolSummarySchema = obj(
  {
    isError: bool(),
    durationMs: opt(num()),
    error: opt(str()),
  },
  { open: true },
);

const LiveNestedToolSlotSchema = obj(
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

const LiveRunFailureSchema = obj(
  {
    taskId: opt(num()),
    inputs: opt(arr(num())),
    reason: str(),
    detail: opt(str()),
    first: opt(num()),
  },
  { open: true },
);

const LiveDocPayloadSchema = obj(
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
type LiveDocPayload = Static<typeof LiveDocPayloadSchema>;

const QueuedSubmissionInputItemSchema = obj(
  {
    id: num(),
    mode: oneOf(["steer", "followUp"]),
    content: union([str(), arr(ContentBlockSchema)]),
    entry: opt(obj({ kind: str(), data: opt(unknown()) }, { open: true })),
    onAbort: opt(lit("keep")),
  },
  { open: true },
);

const QueuedSubmissionWriteItemSchema = obj(
  { id: num(), mode: lit("write"), entry: obj({}, { open: true }) },
  { open: true },
);

const QueuedSubmissionItemSchema = union([
  QueuedSubmissionInputItemSchema,
  QueuedSubmissionWriteItemSchema,
]);

const SubmissionQueuePayloadSchema = obj(
  { items: opt(arr(QueuedSubmissionItemSchema)) },
  { open: true },
);
type SubmissionQueuePayload = Static<typeof SubmissionQueuePayloadSchema>;

const AgentDocPayloadSchema = obj(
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
type AgentDocPayload = Static<typeof AgentDocPayloadSchema>;

const TicketReportNoticeDataSchema = obj({
  body: str(),
  ticketId: TicketIdSchema,
  run: int({ minimum: 1 }),
  status: RunOutcomeSchema,
  specVersion: opt(int({ minimum: 1 })),
  currentSpecVersion: opt(int({ minimum: 1 })),
  conversationId: int({ minimum: 1 }),
  answerEntryId: opt(int({ minimum: 1 })),
  title: str(),
  editedPaths: arr(str()),
});
export type TicketReportNoticeData = Static<typeof TicketReportNoticeDataSchema>;

const inboxNotice = { inboxId: InboxIdSchema, ticketId: opt(TicketIdSchema) };
const questionNotice = {
  ...inboxNotice,
  kind: lit("question"),
  questions: arr(str(), { minItems: 1 }),
};
const subjectNotice = { ...inboxNotice, kind: oneOf(["review", "failure"]), subject: str() };

const InboxAnsweredNoticeDataSchema = union([
  obj({ ...questionNotice, type: lit("inbox_answered"), answers: arr(str(), { minItems: 1 }) }),
  obj({ ...subjectNotice, type: lit("inbox_answered"), response: str() }),
]);
export type InboxAnsweredNoticeData = Static<typeof InboxAnsweredNoticeDataSchema>;

const InboxDismissedNoticeDataSchema = union([
  obj({ ...questionNotice, type: lit("inbox_dismissed") }),
  obj({ ...subjectNotice, type: lit("inbox_dismissed") }),
]);
export type InboxDismissedNoticeData = Static<typeof InboxDismissedNoticeDataSchema>;

export const REPLY_RECOVERY_ENTRY_KIND = "eevee.reply-recovery";
export const ROUTER_MESSAGE_PREFIX = "[Router]\n";

const NoticeDataSchema = union([
  obj({
    type: lit("ticket_message"),
    body: str(),
    ticketId: TicketIdSchema,
    conversationId: int({ minimum: 1 }),
    run: int({ minimum: 1 }),
  }),
  obj({ type: lit("ticket_reports"), reports: arr(TicketReportNoticeDataSchema, { minItems: 1 }) }),
  InboxAnsweredNoticeDataSchema,
  InboxDismissedNoticeDataSchema,
]);
export type NoticeData = Static<typeof NoticeDataSchema>;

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
