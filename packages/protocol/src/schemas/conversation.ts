import type { NonEmptyPath } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  arr,
  bool,
  int,
  lit,
  map,
  nul,
  num,
  obj,
  oneOf,
  opt,
  recursive,
  type Static,
  str,
  tuple,
  union,
  unknown,
  unsafe,
} from "@earendil-works/pi-schema";
import { MAX_MESSAGE_ATTACHMENTS } from "../file-parts.ts";
import { TicketIdSchema, WorkerHistorySchema, WorkerTitleSchema } from "./common.ts";

export * from "./conversation-docs.ts";

export const JsonValueSchema = recursive<JsonValue>("EeveeJsonValue", (json) =>
  union([nul(), bool(), num(), str(), arr(json), map(json)]),
);

const SAFE_SEGMENT_PATTERN = "^(?!(?:__proto__|constructor|prototype)$)";
export const DeltaPathSegmentSchema = union([
  str({ pattern: SAFE_SEGMENT_PATTERN }),
  int({ minimum: 0 }),
]);
export const DeltaPathSchema = arr(DeltaPathSegmentSchema);
export const NonEmptyDeltaPathSchema = unsafe<NonEmptyPath>(
  arr(DeltaPathSegmentSchema, { minItems: 1 }),
);

export const DeltaOpSchema = union([
  tuple([lit("r"), JsonValueSchema]),
  tuple([lit("s"), NonEmptyDeltaPathSchema, JsonValueSchema]),
  tuple([lit("d"), NonEmptyDeltaPathSchema]),
  tuple([lit("a"), NonEmptyDeltaPathSchema, str()]),
  tuple([lit("t"), NonEmptyDeltaPathSchema, int({ minimum: 0 })]),
  tuple([
    lit("p"),
    DeltaPathSchema,
    int({ minimum: 0 }),
    int({ minimum: 0 }),
    arr(JsonValueSchema),
  ]),
  tuple([lit("m"), DeltaPathSchema, arr(int({ minimum: 0 }), { uniqueItems: true })]),
]);
export type DeltaOp = Static<typeof DeltaOpSchema>;

export const ConversationRecordSchema = obj(
  {
    id: int({ minimum: 1 }),
    parent: opt(obj({ conversationId: int({ minimum: 1 }), at: int({ minimum: 1 }) })),
    owner: opt(obj({ conversationId: int({ minimum: 1 }), taskId: int({ minimum: 1 }) })),
  },
  { open: true },
);
export type ConversationRecordPayload = Static<typeof ConversationRecordSchema>;

export const EntryModelMessageSchema = obj(
  {
    role: str({ minLength: 1 }),
    content: opt(unknown()),
    toolName: opt(str()),
    toolCallId: opt(str()),
    isError: opt(bool()),
    details: opt(unknown()),
    durationMs: opt(num()),
    stopReason: opt(str()),
    errorMessage: opt(str()),
    timestamp: opt(num()),
    usage: opt(
      obj(
        {
          input: opt(num()),
          output: opt(num()),
          cacheRead: opt(num()),
          cacheWrite: opt(num()),
          totalTokens: opt(num()),
          cost: opt(
            obj(
              {
                input: opt(num()),
                output: opt(num()),
                cacheRead: opt(num()),
                cacheWrite: opt(num()),
                total: opt(num()),
              },
              { open: true },
            ),
          ),
        },
        { open: true },
      ),
    ),
  },
  { open: true },
);
export type EntryModelMessagePayload = Static<typeof EntryModelMessageSchema>;

export const EntryRecordSchema = obj(
  {
    id: int({ minimum: 1 }),
    conversationId: int({ minimum: 1 }),
    kind: str({ minLength: 1 }),
    model: opt(arr(EntryModelMessageSchema)),
    data: opt(unknown()),
    head: opt(int({ minimum: 1 })),
    edits: opt(arr(obj({}, { open: true }))),
    byTaskId: opt(int({ minimum: 1 })),
  },
  { open: true },
);
export type EntryRecordPayload = Static<typeof EntryRecordSchema>;

export const ConversationViewPayloadSchema = obj({
  conversation: ConversationRecordSchema,
  entries: arr(EntryRecordSchema),
  before: opt(int({ minimum: 1 })),
  docs: map(obj({}, { open: true })),
});
export type ConversationViewPayload = Static<typeof ConversationViewPayloadSchema>;

export const ConversationSnapshotEventSchema = obj({ view: ConversationViewPayloadSchema });
export type ConversationSnapshotEvent = Static<typeof ConversationSnapshotEventSchema>;

export const ConversationPatchEventSchema = obj({ ops: arr(DeltaOpSchema), retired: bool() });
export type ConversationPatchEvent = Static<typeof ConversationPatchEventSchema>;

export const ConversationFailedEventSchema = obj({ message: str({ minLength: 1 }) });
export type ConversationFailedEvent = Static<typeof ConversationFailedEventSchema>;

export const ListEntriesResponseSchema = obj({
  entries: arr(EntryRecordSchema),
  nextCursor: opt(str({ minLength: 1 })),
});
export type ListEntriesResponse = Static<typeof ListEntriesResponseSchema>;

export const InlineMessageAttachmentSchema = obj({
  kind: lit("inline"),
  name: opt(str({ minLength: 1 })),
  mimeType: str({ minLength: 1 }),
  data: str({ minLength: 1 }),
});
export type InlineMessageAttachment = Static<typeof InlineMessageAttachmentSchema>;

export const WorkspaceMessageAttachmentSchema = obj({
  kind: lit("workspace"),
  workspace: int({ minimum: 0 }),
  path: str({ minLength: 1 }),
  name: opt(str({ minLength: 1 })),
  mimeType: opt(str({ minLength: 1 })),
});
export type WorkspaceMessageAttachment = Static<typeof WorkspaceMessageAttachmentSchema>;

export const MessageAttachmentSchema = union([
  InlineMessageAttachmentSchema,
  WorkspaceMessageAttachmentSchema,
]);
export type MessageAttachment = Static<typeof MessageAttachmentSchema>;

export const CompactConversationRequestSchema = obj({
  instructions: opt(str()),
});
export type CompactConversationRequest = Static<typeof CompactConversationRequestSchema>;

export const CompactConversationResponseSchema = obj({
  ok: lit(true),
  compacted: opt(bool()),
  reason: opt(str()),
});
export type CompactConversationResponse = Static<typeof CompactConversationResponseSchema>;

export const WithdrawRouterInputRequestSchema = obj({
  id: int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
});
export const RestoreRouterInputsResponseSchema = obj({
  restored: arr(obj({ id: int({ minimum: 1 }), text: str() })),
});
export type RestoreRouterInputsResponse = Static<typeof RestoreRouterInputsResponseSchema>;

export const ListPromptTemplatesResponseSchema = obj({
  templates: arr(obj({ name: str(), description: str(), argumentHint: opt(str()) })),
});
export type ListPromptTemplatesResponse = Static<typeof ListPromptTemplatesResponseSchema>;

export const InputModeSchema = oneOf(["steer", "followUp"]);
export type InputMode = Static<typeof InputModeSchema>;
export const RouterInputModeSchema = InputModeSchema;
export type RouterInputMode = InputMode;

export const RequestIdSchema = str({ pattern: "^[A-Za-z0-9._:-]{1,128}$" });

const submission = { requestId: opt(RequestIdSchema), mode: opt(InputModeSchema) } as const;
const withText = {
  ...submission,
  attachments: opt(arr(MessageAttachmentSchema, { maxItems: MAX_MESSAGE_ATTACHMENTS })),
};
const withAttachments = {
  ...submission,
  attachments: arr(MessageAttachmentSchema, { minItems: 1, maxItems: MAX_MESSAGE_ATTACHMENTS }),
};

const ticket = opt(obj({ ticketId: TicketIdSchema }));
export const SendMessageRequestSchema = union([
  obj({ text: str({ minLength: 1 }), ticket, ...withText }),
  obj({ text: opt(str()), ticket, ...withAttachments }),
]);
export type SendMessageRequest = Static<typeof SendMessageRequestSchema>;

export const WorkerTargetSchema = union([
  obj({
    kind: lit("new"),
    title: WorkerTitleSchema,
    assignment: str({ minLength: 1, description: "Independent scope for this Worker" }),
    profile: opt(str({ minLength: 1 })),
    history: opt(WorkerHistorySchema),
  }),
  obj({ kind: lit("continue"), conversationId: int({ minimum: 1 }) }),
]);
export type WorkerTarget = Static<typeof WorkerTargetSchema>;

export const SendTicketRequestSchema = union([
  obj({ target: WorkerTargetSchema, content: str({ minLength: 1 }), ...withText }),
  obj({ target: WorkerTargetSchema, content: opt(str()), ...withAttachments }),
]);
export type SendTicketRequest = Static<typeof SendTicketRequestSchema>;

export const SendRouterMessageResponseSchema = obj({
  ok: lit(true),
  requestId: opt(RequestIdSchema),
  submissionId: opt(int({ minimum: 1 })),
  mode: opt(RouterInputModeSchema),
  deduplicated: opt(bool()),
});
export type SendRouterMessageResponse = Static<typeof SendRouterMessageResponseSchema>;
