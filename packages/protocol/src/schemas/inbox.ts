import {
  arr,
  bool,
  int,
  lit,
  num,
  obj,
  opt,
  type Static,
  str,
  union,
} from "@earendil-works/pi-schema";
import { InboxIdSchema, InboxKindSchema, InboxStatusSchema, WorkerIdSchema } from "./common.ts";

export const EntryRefSchema = obj({
  conversationId: int({ minimum: 1 }),
  entryId: int({ minimum: 1 }),
});
export type EntryRef = Static<typeof EntryRefSchema>;

export const QuestionOptionSchema = union([
  str({ minLength: 1 }),
  obj({
    label: str({ minLength: 1 }),
    description: opt(str()),
    preview: opt(str()),
  }),
]);
export type QuestionOption = Static<typeof QuestionOptionSchema>;

export const QuestionItemSchema = obj({
  question: str({ minLength: 1 }),
  options: opt(arr(QuestionOptionSchema)),
  recommended: opt(str()),
  multiSelect: opt(bool()),
});
export type QuestionItem = Static<typeof QuestionItemSchema>;

export const InboxPayloadSchema = union([
  obj({
    kind: lit("question"),
    items: arr(QuestionItemSchema, { minItems: 1 }),
    answers: opt(arr(str())),
  }),
  obj({
    kind: lit("review"),
    summary: str({ minLength: 1 }),
    answerRef: opt(EntryRefSchema),
    response: opt(str()),
  }),
  obj({
    kind: lit("failure"),
    message: str({ minLength: 1 }),
    detail: opt(str()),
    response: opt(str()),
  }),
]);
export type InboxPayload = Static<typeof InboxPayloadSchema>;

export const InboxItemSchema = obj({
  id: InboxIdSchema,
  workerId: opt(WorkerIdSchema),
  kind: InboxKindSchema,
  status: InboxStatusSchema,
  payload: InboxPayloadSchema,
  createdAt: num(),
  updatedAt: num(),
});
export type InboxItem = Static<typeof InboxItemSchema>;

export const AnswerInboxRequestSchema = union([
  obj({ answers: arr(str(), { minItems: 1 }) }),
  obj({ response: str({ minLength: 1 }) }),
]);
export type AnswerInboxRequest = Static<typeof AnswerInboxRequestSchema>;

export const InboxItemResponseSchema = obj({
  item: InboxItemSchema,
});
export type InboxItemResponse = Static<typeof InboxItemResponseSchema>;

export const ListInboxResponseSchema = obj({ inbox: arr(InboxItemSchema) });
export type ListInboxResponse = Static<typeof ListInboxResponseSchema>;
