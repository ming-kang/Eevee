import {
  arr,
  int,
  lit,
  obj,
  opt,
  type Schema,
  type Static,
  str,
  union,
} from "@earendil-works/pi-schema";
import {
  ActorSchema,
  QuestionId,
  RunOutcomeSchema,
  TicketId,
  validateWithSchema,
  WorkerId,
} from "./common.ts";

export const BLOB_ID_PATTERN = "^[a-f0-9]{64}$";

export const WorkerReplyNoticeDataSchema = obj({
  body: str(),
  ticketId: TicketId.schema,
  status: RunOutcomeSchema,
  workerId: WorkerId.schema,
  workerTitle: opt(str()),
  answerEntryId: opt(int({ minimum: 1 })),
  title: str(),
  editedPaths: arr(str()),
  closedBy: opt(ActorSchema),
});
export type WorkerReplyNoticeData = Static<typeof WorkerReplyNoticeDataSchema>;

export const QuestionAnsweredNoticeDataSchema = obj({
  type: lit("question_answered"),
  questionId: QuestionId.schema,
  ticketId: opt(TicketId.schema),
  questions: arr(str(), { minItems: 1 }),
  answers: arr(str(), { minItems: 1 }),
});
export type QuestionAnsweredNoticeData = Static<typeof QuestionAnsweredNoticeDataSchema>;

export const TicketUpdateNoticeDataSchema = obj({
  type: lit("ticket_update"),
  ticketId: TicketId.schema,
  body: str(),
});
export type TicketUpdateNoticeData = Static<typeof TicketUpdateNoticeDataSchema>;

export const REPLY_RECOVERY_ENTRY_KIND = "eevee.reply-recovery";

export const ROUTER_MESSAGE_ENTRY_KIND = "eevee.router-message";
export const RouterMessageDataSchema = obj({
  text: str(),
  assignment: opt(obj({ ticketId: TicketId.schema, title: str() })),
});
export type RouterMessageData = Static<typeof RouterMessageDataSchema>;

export const NoticeDataSchema = union([
  obj({
    type: lit("ticket_message"),
    body: str(),
    ticketId: TicketId.schema,
    workerId: WorkerId.schema,
    replies: opt(arr(WorkerReplyNoticeDataSchema, { minItems: 1 })),
  }),
  obj({ type: lit("worker_replies"), replies: arr(WorkerReplyNoticeDataSchema, { minItems: 1 }) }),
  QuestionAnsweredNoticeDataSchema,
  TicketUpdateNoticeDataSchema,
]);
export type NoticeData = Static<typeof NoticeDataSchema>;

function parseOptionalWithSchema<S extends Schema>(schema: S, raw: unknown): Static<S> | undefined {
  const result = validateWithSchema(schema, raw);
  return result.ok ? result.value : undefined;
}

export function parseRouterMessageData(raw: unknown): RouterMessageData | undefined {
  return parseOptionalWithSchema(RouterMessageDataSchema, raw);
}

export function parseNoticeData(raw: unknown): NoticeData | undefined {
  return parseOptionalWithSchema(NoticeDataSchema, raw);
}
