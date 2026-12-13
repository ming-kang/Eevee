import type { AssistantMessage, Message, UserMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  CompactionEntry,
  type EntryRecord,
  ResetEntry,
  SystemEntry,
  ToolResultEntry,
  UserEntry,
} from "@earendil-works/pi-durable";
import { TASK_NOTIFICATION_ENTRY_KIND } from "@eevee/agent";
import type { MemoryLeafDraft } from "@eevee/memory";
import {
  type NoticeData,
  parseFilePart,
  parseNoticeData,
  type TicketReportNoticeData,
} from "@eevee/protocol";
import { DATE_ANCHOR_ENTRY_KIND, NOTICE_ENTRY_KIND, ROUTER_RETRY_ENTRY_KIND } from "./docs.ts";
import { REPORT_BLOCK_SEPARATOR, ticketReportHeading } from "./notice.ts";

export const MEMORY_PROJECTION_VERSION = 1;

const TICKET_ID_PATTERN = /\btk-[a-z0-9]{8}\b/g;
const SEALING_KINDS = new Set([DATE_ANCHOR_ENTRY_KIND, TASK_NOTIFICATION_ENTRY_KIND]);

type StagedText = {
  readonly entryId: number;
  readonly at: number;
  readonly text: string;
};

function firstTimestamp(entry: EntryRecord): number {
  return entry.model?.[0]?.timestamp ?? 0;
}

function userContentText(content: UserMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => {
      if (part.type === "image") return "[image]";
      const file = parseFilePart(part.text);
      return file === undefined ? part.text : `[file: ${file.path ?? file.name}]`;
    })
    .join("\n");
}

function assistantText(message: AssistantMessage): string {
  if (message.stopReason === "error" || message.stopReason === "aborted") return "";
  return message.content
    .flatMap((block) =>
      block.type === "text" && block.text.trim() !== "" ? [block.text.trim()] : [],
    )
    .join("\n\n");
}

function referencedTickets(text: string, known: readonly (string | undefined)[]): string[] {
  const ids = new Set<string>();
  for (const id of known) if (id !== undefined) ids.add(id);
  for (const match of text.matchAll(TICKET_ID_PATTERN)) ids.add(match[0]);
  return [...ids];
}

function reportParts(
  content: UserMessage["content"],
  reports: readonly TicketReportNoticeData[],
): string[] {
  if (typeof content === "string") {
    return reports.length === 1 ? [content] : reports.map(unavailableReport);
  }
  if (content.length !== reports.length || content.some((block) => block.type !== "text")) {
    return reports.map(unavailableReport);
  }
  return content.map((block, index) => {
    const text = block.type === "text" ? block.text : "";
    return index < content.length - 1 && text.endsWith(REPORT_BLOCK_SEPARATOR)
      ? text.slice(0, -REPORT_BLOCK_SEPARATOR.length)
      : text;
  });
}

function unavailableReport(report: TicketReportNoticeData): string {
  return `${ticketReportHeading(report)} (report text unavailable)`;
}

function noticeLeaves(entry: EntryRecord, notice: NoticeData): MemoryLeafDraft[] {
  const message = entry.model?.find((item): item is UserMessage => item.role === "user");
  if (message === undefined) return [];
  const at = message.timestamp;
  if (notice.type === "inbox_answered" || notice.type === "inbox_dismissed") {
    const text = userContentText(message.content);
    return [
      {
        sourceKey: `${entry.id}`,
        entryId: entry.id,
        source: "inbox",
        at,
        text,
        ticketIds: referencedTickets(text, [notice.ticketId]),
        inboxId: notice.inboxId,
      },
    ];
  }
  const reports = notice.type === "ticket_report" ? [notice] : notice.reports;
  const parts = reportParts(message.content, reports);
  return reports.map((report, index) => {
    const text = parts[index] ?? unavailableReport(report);
    return {
      sourceKey: reports.length === 1 ? `${entry.id}` : `${entry.id}:${index}`,
      entryId: entry.id,
      source: "report",
      at,
      text,
      ticketIds: referencedTickets(text, [report.ticketId]),
      report: {
        status: report.status,
        conversationId: report.conversationId,
        ...(report.answerEntryId === undefined ? {} : { answerEntryId: report.answerEntryId }),
      },
    };
  });
}

const hasUserMessage = (messages: readonly Message[] | undefined) =>
  messages?.some((message) => message.role === "user") === true;

export class MemoryProjection {
  #cursor: number;
  #scanned: number;
  #staged: StagedText[] = [];
  #published: MemoryLeafDraft[] = [];

  constructor(cursorEntryId: number) {
    this.#cursor = cursorEntryId;
    this.#scanned = cursorEntryId;
  }

  get cursorEntryId(): number {
    return this.#cursor;
  }

  get scannedEntryId(): number {
    return this.#scanned;
  }

  push(entry: EntryRecord): void {
    if (entry.id <= this.#scanned) return;
    this.#scanned = entry.id;
    this.#apply(entry);
    const first = this.#staged[0];
    this.#cursor = first === undefined ? entry.id : first.entryId - 1;
  }

  take(): MemoryLeafDraft[] {
    const published = this.#published;
    this.#published = [];
    return published;
  }

  pendingBefore(firstKept: number): MemoryLeafDraft | undefined {
    return this.#draftOf(this.#staged.filter((item) => item.entryId < firstKept));
  }

  #apply(entry: EntryRecord): void {
    if (AssistantEntry.is(entry)) {
      const message = entry.model?.[0];
      const text = message?.role === "assistant" ? assistantText(message) : "";
      if (text !== "") this.#staged.push({ entryId: entry.id, at: firstTimestamp(entry), text });
      return;
    }
    if (UserEntry.is(entry)) {
      this.#seal();
      const message = entry.model?.[0];
      if (message?.role !== "user") return;
      const text = userContentText(message.content);
      if (text.trim() === "") return;
      this.#published.push({
        sourceKey: `${entry.id}`,
        entryId: entry.id,
        source: "user",
        at: message.timestamp,
        text,
        ticketIds: referencedTickets(text, []),
      });
      return;
    }
    if (entry.kind === NOTICE_ENTRY_KIND) {
      this.#seal();
      const notice = parseNoticeData(entry.data);
      if (notice !== undefined) this.#published.push(...noticeLeaves(entry, notice));
      return;
    }
    if (entry.kind === ROUTER_RETRY_ENTRY_KIND) {
      const targets = new Set<number>(entry.edits?.map((edit) => edit.target));
      this.#staged = this.#staged.filter((item) => !targets.has(item.entryId));
      return;
    }
    if (CompactionEntry.is(entry)) {
      const firstKept = entry.head ?? 0;
      this.#publish(this.#staged.filter((item) => item.entryId < firstKept));
      this.#staged = this.#staged.filter((item) => item.entryId >= firstKept);
      return;
    }
    if (ResetEntry.is(entry) || SEALING_KINDS.has(entry.kind)) {
      this.#seal();
      return;
    }
    if (ToolResultEntry.is(entry) || SystemEntry.is(entry)) return;
    if (hasUserMessage(entry.model)) this.#seal();
  }

  #seal(): void {
    this.#publish(this.#staged);
    this.#staged = [];
  }

  #publish(staged: readonly StagedText[]): void {
    const draft = this.#draftOf(staged);
    if (draft !== undefined) this.#published.push(draft);
  }

  #draftOf(staged: readonly StagedText[]): MemoryLeafDraft | undefined {
    const first = staged[0];
    if (first === undefined) return undefined;
    const text = staged.map((item) => item.text).join("\n\n");
    return {
      sourceKey: `${first.entryId}`,
      entryId: first.entryId,
      source: "assistant",
      at: first.at,
      text,
      ticketIds: referencedTickets(text, []),
    };
  }
}
