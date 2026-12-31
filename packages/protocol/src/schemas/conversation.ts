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
import { WorkerId, WorkerProfileSchema, WorkerTitleSchema } from "./common.ts";

export * from "./conversation-docs.ts";
export * from "./router-input.ts";

const JsonValueSchema = recursive<JsonValue>("EeveeJsonValue", (json) =>
  union([nul(), bool(), num(), str(), arr(json), map(json)]),
);

const SAFE_SEGMENT_PATTERN = "^(?!(?:__proto__|constructor|prototype)$)";
const DeltaPathSegmentSchema = union([str({ pattern: SAFE_SEGMENT_PATTERN }), int({ minimum: 0 })]);
const DeltaPathSchema = arr(DeltaPathSegmentSchema);
const NonEmptyDeltaPathSchema = unsafe<NonEmptyPath>(arr(DeltaPathSegmentSchema, { minItems: 1 }));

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

const ConversationRecordSchema = obj(
  {
    id: int({ minimum: 1 }),
    parent: opt(obj({ conversationId: int({ minimum: 1 }), at: int({ minimum: 1 }) })),
    owner: opt(obj({ conversationId: int({ minimum: 1 }), taskId: int({ minimum: 1 }) })),
  },
  { open: true },
);

const EntryModelMessageSchema = obj(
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

const EntryRecordSchema = obj(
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

export const ConversationPatchEventSchema = obj({ ops: arr(DeltaOpSchema), retired: bool() });
export type ConversationPatchEvent = Static<typeof ConversationPatchEventSchema>;

export const ConversationFailedEventSchema = obj({ message: str({ minLength: 1 }) });

export const ListEntriesResponseSchema = obj({
  entries: arr(EntryRecordSchema),
  nextCursor: opt(str({ minLength: 1 })),
});
export type ListEntriesResponse = Static<typeof ListEntriesResponseSchema>;

export const CompactionFilesSchema = obj({
  readFiles: arr(str()),
  modifiedFiles: arr(str()),
});
export type CompactionFiles = Static<typeof CompactionFilesSchema>;

export const CompactConversationRequestSchema = obj({
  instructions: opt(str()),
});
export type CompactConversationRequest = Static<typeof CompactConversationRequestSchema>;

export const CompactConversationResponseSchema = union([
  obj({ ok: lit(true), compacted: lit(true) }),
  obj({
    ok: lit(true),
    compacted: lit(false),
    reason: oneOf(["too_short", "failed", "stopped"]),
    detail: opt(str()),
  }),
]);
export type CompactConversationResponse = Static<typeof CompactConversationResponseSchema>;

export const ListPromptTemplatesResponseSchema = obj({
  templates: arr(obj({ name: str(), description: str(), argumentHint: opt(str()) })),
});
export type ListPromptTemplatesResponse = Static<typeof ListPromptTemplatesResponseSchema>;

export const WorkerTargetSchema = union([
  obj({
    kind: lit("start"),
    title: WorkerTitleSchema,
    profile: WorkerProfileSchema,
    cwd: opt(str({ minLength: 1 })),
  }),
  obj({ kind: lit("send"), workerId: WorkerId.schema }),
]);
export type WorkerTarget = Static<typeof WorkerTargetSchema>;
