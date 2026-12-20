import { formatEeveeRef, type TicketReportNoticeData, type WorkerId } from "@eevee/protocol";
import { localCalendarDate } from "../date-anchor.ts";

export const MEMORY_SOURCES = [
  "user",
  "assistant",
  "question",
  "dispatch",
  "worker",
  "report",
] as const;
type MemorySource = (typeof MEMORY_SOURCES)[number];

export type MemoryEvent = {
  id: number;
  entryId: number;
  source: MemorySource;
  at: number;
  text: string;
  ticketId?: string;
  workerId?: WorkerId;
  dispatchNo?: number;
  questionId?: string;
  report?: Pick<TicketReportNoticeData, "status" | "workerId" | "answerEntryId">;
};

export type MemoryFilter = {
  source?: MemorySource;
  ticketId?: string;
  from?: number;
  until?: number;
};

export type MemoryQuery = MemoryFilter & {
  query?: string;
  limit: number;
  cursor?: number;
  oldestFirst?: boolean;
};

export type MemoryPeriod = {
  date: string;
  total: number;
  users: number;
  reports: number;
  firstUser: string | null;
};

export interface MemoryIndex {
  position(): { through: number; count: number };
  replaceTail(start: number, events: readonly MemoryEvent[], through: number): void;
  countBefore(entryId: number): number;
  read(start: number, end: number): MemoryEvent[];
  calendar(unit: "year" | "month" | "day", filter: MemoryFilter): MemoryPeriod[];
  search(query: MemoryQuery): MemoryEvent[];
  close(): void;
}

export function memoryDay(at: number): string {
  return localCalendarDate(new Date(at)).date;
}

export function eventHeader(event: MemoryEvent): string {
  const { id, source, at, ticketId } = event;
  const time = new Date(at).toTimeString().slice(0, 5);
  const label = [
    id,
    source === "user" || source === "assistant"
      ? formatEeveeRef({ kind: "message", entryId: event.entryId })
      : undefined,
    memoryDay(at),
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

export function eventText(event: MemoryEvent): string {
  return eventHeader(event) + event.text;
}
