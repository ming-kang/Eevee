import {
  arr,
  bool,
  int,
  lit,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
} from "@earendil-works/pi-schema";
import { QuestionId, TicketId, WorkerId } from "../ids.ts";
import { ActorSchema } from "./common.ts";
import { MessageAttachmentSchema } from "./router-input.ts";

export const ROUTER_HISTORY_SOURCES = [
  "user",
  "assistant",
  "question",
  "dispatch",
  "worker",
  "reply",
] as const;
export type RouterHistorySource = (typeof ROUTER_HISTORY_SOURCES)[number];

export const MARK_TEXT_LIMIT = 2000;
export const MARK_REFERENCE_LIMIT = 16;

const entryId = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const text = str({ maxLength: MARK_TEXT_LIMIT });
const references = arr(entryId, { maxItems: MARK_REFERENCE_LIMIT });

const HistoryMarkSchema = obj({ author: ActorSchema, text, references });
export type HistoryMark = Static<typeof HistoryMarkSchema>;

export const MarkRequestSchema = obj({
  entryId,
  text: opt(text),
  references: opt(references),
  remove: opt(bool()),
  expected: opt(nullable(obj({ text, references }))),
});
export type MarkRequest = Static<typeof MarkRequestSchema>;

export const MarkResponseSchema = obj({ ok: lit(true), marks: arr(HistoryMarkSchema) });
export type MarkResponse = Static<typeof MarkResponseSchema>;

const treeFilters = {
  mode: opt(oneOf(["dialogue", "all", "messages", "images"])),
  source: opt(oneOf(["user", "assistant", "worker", "tool", "compaction"])),
  marked: opt(bool()),
  query: opt(str({ maxLength: 256 })),
};

export const RouterCalendarQuerySchema = obj({
  ...treeFilters,
  month: str({ pattern: "^[0-9]{4}-(?:0[1-9]|1[0-2])$" }),
});
export type RouterCalendarQuery = Static<typeof RouterCalendarQuerySchema>;

export const RouterCalendarSchema = obj({
  conversationId: int({ minimum: 1 }),
  days: arr(
    obj({
      date: str({ pattern: "^[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])$" }),
      entryId,
    }),
    { maxItems: 31 },
  ),
});
export type RouterCalendar = Static<typeof RouterCalendarSchema>;

export const TreeQuerySchema = obj({
  ...treeFilters,
  date: opt(str({ pattern: "^[0-9]{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12][0-9]|3[01]))?)?$" })),
  before: opt(entryId),
  after: opt(entryId),
  around: opt(entryId),
  limit: opt(int({ minimum: 1, maximum: 100 })),
});
export type TreeQuery = Static<typeof TreeQuerySchema>;

export function isTreeSearch(query: TreeQuery) {
  return !!(query.query?.trim() || query.date || query.marked || query.source);
}

export const TreeToolSummarySchema = obj({
  id: str(),
  name: str(),
  preview: str(),
  recordOnly: opt(bool()),
});
export type TreeToolSummary = Static<typeof TreeToolSummarySchema>;

const TreeRowSchema = obj({
  entryId,
  at: num(),
  source: oneOf([...ROUTER_HISTORY_SOURCES, "tool", "compaction", "task"]),
  preview: str(),
  text: opt(str()),
  quote: opt(str()),
  turnEntryId: opt(entryId),
  promptPreview: opt(str()),
  hasMoreText: opt(bool()),
  files: opt(arr(MessageAttachmentSchema)),
  imageRefs: opt(arr(obj({ src: str(), alt: str() }))),
  imageCount: opt(int({ minimum: 1 })),
  tools: opt(arr(TreeToolSummarySchema)),
  marks: arr(HistoryMarkSchema),
  ticketId: opt(TicketId.schema),
  workerId: opt(WorkerId.schema),
  questionId: opt(QuestionId.schema),
  toolCallId: opt(str()),
});
export type TreeRow = Static<typeof TreeRowSchema>;

export const RouterMessageLookupSchema = obj({
  entryIds: arr(entryId, { minItems: 1, maxItems: 100 }),
});
export type RouterMessageLookup = Static<typeof RouterMessageLookupSchema>;
export const RouterMessageLookupResponseSchema = obj({
  rows: arr(TreeRowSchema, { maxItems: 100 }),
});
export type RouterMessageLookupResponse = Static<typeof RouterMessageLookupResponseSchema>;

export function isHistoryMessage({ source }: Pick<TreeRow, "source">) {
  return source === "user" || source === "assistant";
}

export const TreePageSchema = obj({
  conversationId: int({ minimum: 1 }),
  rows: arr(TreeRowSchema),
  older: bool(),
  newer: bool(),
});
export type TreePage = Static<typeof TreePageSchema>;
