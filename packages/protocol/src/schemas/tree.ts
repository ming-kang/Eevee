import { arr, bool, int, num, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-schema";
import { QuestionId, TicketId } from "../ids.ts";
import { ActorSchema } from "./common.ts";

export const MARK_TEXT_LIMIT = 2000;
export const MARK_REFERENCE_LIMIT = 16;

const entryId = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const text = str({ maxLength: MARK_TEXT_LIMIT });
const references = arr(entryId, { maxItems: MARK_REFERENCE_LIMIT });

export const HistoryMarkSchema = obj({ author: ActorSchema, text, references });
export type HistoryMark = Static<typeof HistoryMarkSchema>;

export const MarkRequestSchema = obj({
  entryId,
  text: opt(text),
  references: opt(references),
  remove: opt(bool()),
});
export type MarkRequest = Static<typeof MarkRequestSchema>;

export const TreeQuerySchema = obj({
  mode: opt(oneOf(["dialogue", "user", "marked", "all"])),
  query: opt(str({ maxLength: 256 })),
  date: opt(str({ pattern: "^[0-9]{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12][0-9]|3[01]))?)?$" })),
  before: opt(entryId),
  after: opt(entryId),
  around: opt(entryId),
  limit: opt(int({ minimum: 1, maximum: 100 })),
});
export type TreeQuery = Static<typeof TreeQuerySchema>;

export const TreeRowSchema = obj({
  entryId,
  at: num(),
  source: oneOf([
    "user",
    "assistant",
    "worker",
    "dispatch",
    "report",
    "question",
    "tool",
    "compaction",
    "task",
  ]),
  preview: str(),
  marks: arr(HistoryMarkSchema),
  ticketId: opt(TicketId.schema),
  questionId: opt(QuestionId.schema),
  toolCallId: opt(str()),
});
export type TreeRow = Static<typeof TreeRowSchema>;

export const TreePageSchema = obj({
  conversationId: int({ minimum: 1 }),
  rows: arr(TreeRowSchema),
  older: bool(),
  newer: bool(),
});
export type TreePage = Static<typeof TreePageSchema>;
