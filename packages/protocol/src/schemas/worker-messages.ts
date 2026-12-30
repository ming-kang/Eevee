import {
  arr,
  bool,
  int,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
} from "@earendil-works/pi-schema";

const entryId = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const ordinal = int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
export const MAX_WORKER_MESSAGES = 41;

export const WorkerMessagesQuerySchema = obj({
  index: opt(ordinal),
  entryId: opt(entryId),
  limit: opt(int({ minimum: 1, maximum: MAX_WORKER_MESSAGES })),
  includeBody: opt(bool()),
});
export type WorkerMessagesQuery = Static<typeof WorkerMessagesQuerySchema>;

export const WorkerMessageRowSchema = obj({
  index: ordinal,
  entryId,
  kind: oneOf(["instruction", "text", "report"]),
  at: opt(num()),
  preview: str({ maxLength: 160 }),
  body: opt(str()),
});
export type WorkerMessageRow = Static<typeof WorkerMessageRowSchema>;

export const WorkerMessagesPageSchema = obj({
  conversationId: int({ minimum: 1 }),
  through: ordinal,
  total: ordinal,
  firstEntryId: nullable(entryId),
  focus: nullable(ordinal),
  rows: arr(WorkerMessageRowSchema, { maxItems: MAX_WORKER_MESSAGES }),
});
export type WorkerMessagesPage = Static<typeof WorkerMessagesPageSchema>;
