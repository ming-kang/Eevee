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
import { InboxIdSchema, InboxKindSchema, InboxStatusSchema, TicketIdSchema } from "./common.ts";

export { type EntryRef, EntryRefSchema } from "./common.ts";

export const QuestionOptionSchema = obj({
  label: str({ minLength: 1 }),
  description: opt(str()),
  preview: opt(str()),
});
export type QuestionOption = Static<typeof QuestionOptionSchema>;

export const QuestionItemSchema = obj({
  question: str({ minLength: 1 }),
  options: opt(arr(QuestionOptionSchema)),
  recommended: opt(
    str({ description: "Exact label of the recommended option, without a recommendation tag." }),
  ),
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
    reportRun: opt(int({ minimum: 1 })),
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
  ticketId: opt(TicketIdSchema),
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
