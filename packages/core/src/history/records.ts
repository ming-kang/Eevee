import type { Context } from "@earendil-works/chord/context";
import {
  type Annotation,
  annotationBlock,
  formatEeveeRef,
  type HistoryMark,
  isHistoryMessage,
  type MessageAttachment,
  type QuestionId,
  type RouterCalendar,
  type RouterHistorySource,
  type RouterTurnsQuery,
  type TicketId,
  type TreeQuery,
  type TreeRow,
  type TreeToolSummary,
  type WorkerId,
  type WorkerReplyNoticeData,
} from "@eevee/protocol";
import { localCalendarDate } from "../date-anchor.ts";

export type RouterHistoryEvent = {
  id: number;
  entryId: number;
  source: RouterHistorySource;
  at: number;
  text: string;
  bodyEnd?: number;
  annotations?: Annotation[];
  imageCount?: number;
  files?: MessageAttachment[];
  imageRefs?: TreeRow["imageRefs"];
  ticketId?: TicketId;
  workerId?: WorkerId;
  questionId?: QuestionId;
  reply?: Pick<WorkerReplyNoticeData, "status" | "workerId" | "answerEntryId">;
};

export type HistoryHit = RouterHistoryEvent & { marks?: HistoryMark[] };

export type HistoryActivity = {
  entryId: number;
  at: number;
  source: "tool" | "task" | "compaction";
  text: string;
  toolCallId?: string;
  tools?: TreeToolSummary[];
  searchText?: string;
};

export type HistoryUpdate = {
  activity: HistoryActivity[];
  reset: boolean;
};

export type MarksFilter = {
  markedIds?: readonly number[];
  markNeedles?: readonly (readonly number[])[];
};

export type TreeFilter = Pick<TreeQuery, "query" | "source" | "marked"> &
  MarksFilter & {
    mode: NonNullable<TreeQuery["mode"]>;
    from?: number;
    until?: number;
  };
export type TreeSlice = TreeFilter &
  Pick<TreeQuery, "before" | "after"> & {
    limit: number;
    dialogueTools?: boolean;
    entryIds?: readonly number[];
  };
export type TreeEntry = (RouterHistoryEvent | HistoryActivity) & {
  prompt?: RouterHistoryEvent;
  marks?: HistoryMark[];
  tools?: TreeToolSummary[];
};

export type RouterHistoryFilter = MarksFilter & {
  marked?: boolean;
  source?: RouterHistorySource;
  ticketId?: string;
  from?: number;
  until?: number;
};

export type RouterHistoryQuery = RouterHistoryFilter & {
  ownerTicketId?: TicketId;
  query?: string;
  limit: number;
  cursor?: number;
  oldestFirst?: boolean;
};

export type RouterHistoryPeriod = {
  date: string;
  total: number;
  users: number;
  replies: number;
  firstUser: string | null;
};

export type TurnWindow = {
  total: number;
  firstEntryId: number;
  focus: number;
  start: number;
  events: RouterHistoryEvent[];
};

export type RouterHistoryAccess = (context: Context) => Promise<RouterHistoryIndex>;

export interface RouterHistoryIndex {
  position(): { through: number; count: number };
  replaceTail(
    start: number,
    events: readonly RouterHistoryEvent[],
    through: number,
    update?: HistoryUpdate,
  ): void;
  byEntry(entryId: number): RouterHistoryEvent[];
  following(id: number, limit: number): RouterHistoryEvent[];
  calendar(unit: "year" | "month" | "day", filter: RouterHistoryFilter): RouterHistoryPeriod[];
  search(query: RouterHistoryQuery): HistoryHit[];
  treeDays(query: TreeFilter): RouterCalendar["days"];
  tree(query: TreeSlice): TreeEntry[][];
  turns(query: RouterTurnsQuery & { limit: number }): TurnWindow | undefined;
  close(): void;
}

export function eventDay(at: number): string {
  return localCalendarDate(new Date(at)).date;
}

export function eventHeader(event: RouterHistoryEvent): string {
  const { source, at, ticketId, entryId } = event;
  const time = new Date(at).toTimeString().slice(0, 5);
  const label = [
    isHistoryMessage(event) ? formatEeveeRef({ kind: "message", entryId }) : `m-${entryId}`,
    eventDay(at),
    time,
    source,
    event.imageCount && `[images: ${event.imageCount}]`,
    ticketId,
    event.workerId && `Worker ${event.workerId}`,
    event.reply?.answerEntryId !== undefined
      ? formatEeveeRef({
          kind: "message",
          workerId: event.reply.workerId,
          entryId: event.reply.answerEntryId,
        })
      : undefined,
    event.reply?.status !== "replied" && event.reply?.status,
  ].filter(Boolean);
  return `[${label.join(" ")}]\n`;
}

export function eventBody({
  text,
  annotations,
}: Pick<RouterHistoryEvent, "text" | "annotations">): string {
  return annotations?.length
    ? [annotationBlock(annotations), text].filter(Boolean).join("\n\n")
    : text;
}

export function eventText(event: RouterHistoryEvent): string {
  return eventHeader(event) + eventBody(event);
}
