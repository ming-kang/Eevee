import {
  type Actor,
  formatEeveeRef,
  type HistoryMark,
  type MarkRequest,
  type TicketReportNoticeData,
  type TreeQuery,
  type WorkerId,
} from "@eevee/protocol";
import { localCalendarDate } from "../date-anchor.ts";

export const ROUTER_HISTORY_SOURCES = [
  "user",
  "assistant",
  "question",
  "dispatch",
  "worker",
  "report",
] as const;
type RouterHistorySource = (typeof ROUTER_HISTORY_SOURCES)[number];

export type RouterHistoryEvent = {
  id: number;
  entryId: number;
  source: RouterHistorySource;
  at: number;
  text: string;
  ticketId?: string;
  workerId?: WorkerId;
  dispatchNo?: number;
  questionId?: string;
  report?: Pick<TicketReportNoticeData, "status" | "workerId" | "answerEntryId">;
};

export type HistoryHit = RouterHistoryEvent & { marks?: HistoryMark[] };

export type HistoryActivity = {
  entryId: number;
  at: number;
  source: "tool" | "task" | "compaction";
  text: string;
  toolCallId?: string;
};

export type HistoryUpdate = {
  marks: (MarkRequest & { author: Actor })[];
  activity: HistoryActivity[];
  hidden: number[];
  reset: boolean;
};

export type TreeSlice = Pick<TreeQuery, "mode" | "query" | "before" | "after"> & {
  from?: number;
  until?: number;
  limit: number;
};
export type TreeEntry = (RouterHistoryEvent | HistoryActivity) & { marks?: HistoryMark[] };

export type RouterHistoryFilter = {
  marked?: boolean;
  source?: RouterHistorySource;
  ticketId?: string;
  from?: number;
  until?: number;
};

export type RouterHistoryQuery = RouterHistoryFilter & {
  query?: string;
  limit: number;
  cursor?: number;
  oldestFirst?: boolean;
};

export type RouterHistoryPeriod = {
  date: string;
  total: number;
  users: number;
  reports: number;
  firstUser: string | null;
};

export interface RouterHistoryIndex {
  position(): { through: number; count: number };
  replaceTail(
    start: number,
    events: readonly RouterHistoryEvent[],
    through: number,
    update?: HistoryUpdate,
  ): void;
  countBefore(entryId: number): number;
  read(start: number, end: number): RouterHistoryEvent[];
  calendar(unit: "year" | "month" | "day", filter: RouterHistoryFilter): RouterHistoryPeriod[];
  search(query: RouterHistoryQuery): HistoryHit[];
  tree(query: TreeSlice): TreeEntry[];
  close(): void;
}

export function eventDay(at: number): string {
  return localCalendarDate(new Date(at)).date;
}

export function eventHeader(event: RouterHistoryEvent): string {
  const { id, source, at, ticketId } = event;
  const time = new Date(at).toTimeString().slice(0, 5);
  const label = [
    id,
    source === "user" || source === "assistant"
      ? formatEeveeRef({ kind: "message", entryId: event.entryId })
      : undefined,
    eventDay(at),
    time,
    source,
    ticketId,
    event.workerId && `Worker ${event.workerId}`,
    event.report?.answerEntryId
      ? formatEeveeRef({ kind: "worker", workerId: event.report.workerId, view: "report" })
      : undefined,
    event.report?.status,
  ].filter((part) => part !== undefined);
  return `[${label.join(" ")}]\n`;
}

export function eventText(event: RouterHistoryEvent): string {
  return eventHeader(event) + event.text;
}
