import { defineDoc } from "@earendil-works/pi-durable";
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

export type Episode = {
  start: number;
  end: number;
  fromAt: number;
  toAt: number;
  title: string;
  importance: "low" | "normal" | "high";
  brief: string;
  detailed: string;
};

export const EpisodesDoc = defineDoc<{
  episodes: Episode[];
  inspected: number;
  inspectedThrough: number;
}>({
  kind: "eevee.router-episodes",
  version: 1,
  scope: "session",
  initial: () => ({ episodes: [], inspected: 0, inspectedThrough: 0 }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

export type MemoryQuery = {
  query: string;
  source?: MemorySource;
  ticketId?: string;
  from?: number;
  until?: number;
  limit: number;
};

export interface MemoryIndex {
  position(): { through: number; count: number };
  replaceTail(start: number, events: readonly MemoryEvent[], through: number): void;
  countBefore(entryId: number): number;
  read(start: number, end: number): MemoryEvent[];
  search(query: MemoryQuery, episodes: readonly Episode[]): (MemoryEvent | Episode)[];
  activeDays(limit: number): string[];
  close(): void;
}

export function memoryDay(at: number): string {
  return localCalendarDate(new Date(at)).date;
}

export function episodeRange(episode: Episode): string {
  return `${episode.start}..${episode.end - 1}`;
}

export function eventHeader(event: MemoryEvent): string {
  const { id, source, at, ticketId } = event;
  const time = new Date(at).toTimeString().slice(0, 5);
  const label = [
    id,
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
