import {
  arr,
  bool,
  int,
  lit,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
} from "@earendil-works/pi-schema";
import { type BackgroundTaskId, QuestionId, TicketId, WorkerId } from "../ids.ts";
import type { TaskShell } from "./common.ts";
import type { RouterQuestion } from "./question.ts";
import { ROUTER_HISTORY_SOURCES } from "./tree.ts";

const positive = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const grepMatch = obj({ file: str(), line: positive, text: str(), context: opt(bool()) });
export type GrepMatchDetail = Static<typeof grepMatch>;

export const GrepToolDetailsSchema = obj({
  kind: lit("grep"),
  matches: arr(grepMatch),
  truncated: opt(bool()),
  matchLimitReached: opt(num()),
  linesTruncated: opt(bool()),
});
export type GrepToolDetails = Static<typeof GrepToolDetailsSchema>;

const historyRow = obj({
  entryId: positive,
  at: num(),
  source: oneOf([...ROUTER_HISTORY_SOURCES, "router", "tool"]),
  preview: str(),
  quote: opt(str()),
  mark: opt(str()),
  imageCount: opt(positive),
  questionId: opt(QuestionId.schema),
  workerId: opt(WorkerId.schema),
  answerEntryId: opt(positive),
});
export type HistoryResultRow = Static<typeof historyRow>;
export const HistoryToolDetailsSchema = obj({
  kind: lit("history"),
  rows: arr(historyRow),
  truncated: opt(bool()),
});
export type HistoryToolDetails = Static<typeof HistoryToolDetailsSchema>;

export const HistoryCalendarSchema = obj({
  kind: lit("calendar"),
  periods: arr(obj({ date: str(), total: positive, preview: str() })),
  truncated: opt(bool()),
});
export type HistoryCalendar = Static<typeof HistoryCalendarSchema>;

export const TicketListDetailsSchema = obj({
  kind: lit("tickets"),
  tickets: arr(obj({ ticketId: TicketId.schema, title: str(), closed: bool() })),
  truncated: opt(bool()),
});
export type TicketListDetails = Static<typeof TicketListDetailsSchema>;

export type ShellToolDetails = {
  kind: "shell";
  shell: TaskShell;
  command: string;
  cwd?: string;
  exitCode?: number;
  timedOut?: boolean;
  aborted?: boolean;
  backgrounded?: boolean;
  taskId?: BackgroundTaskId;
  spillPath?: string;
  truncated?: boolean;
};

export type AskUserToolDetails = {
  kind: "ask_user";
  item: RouterQuestion;
};
