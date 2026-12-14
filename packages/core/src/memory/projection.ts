import type { Context } from "@earendil-works/chord/context";
import type { Message, ToolCall, UserMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  CompactionEntry,
  type Conversation,
  type Cursor,
  type EntryId,
  type EntryRecord,
  ResetEntry,
  ToolResultEntry,
  UserEntry,
} from "@earendil-works/pi-durable";
import { parseFilePart, parseNoticeData, workerMessagePrefix } from "@eevee/protocol";
import { NOTICE_ENTRY_KIND, ROUTER_RETRY_ENTRY_KIND } from "../docs.ts";
import { REPORT_BLOCK_SEPARATOR, ticketReportHeading } from "../notice.ts";
import type { MemoryEvent, MemoryIndex } from "./records.ts";

type Exchange = Omit<MemoryEvent, "id">;

function userText(content: UserMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => {
      if (part.type === "image") return "[image]";
      const file = parseFilePart(part.text);
      return file ? `[file: ${file.path ?? file.name}]` : part.text;
    })
    .join("\n");
}

function incoming(entry: EntryRecord, message: UserMessage): Exchange[] {
  const base = { entryId: entry.id, at: message.timestamp };
  if (UserEntry.is(entry)) {
    const text = userText(message.content);
    return text.trim() ? [{ ...base, source: "user", text }] : [];
  }
  if (entry.kind !== NOTICE_ENTRY_KIND) return [];
  const notice = parseNoticeData(entry.data);
  if (!notice) return [];
  if (notice.type === "ticket_message") {
    const text = userText(message.content);
    const prefix = workerMessagePrefix(notice.ticketId);
    return [
      {
        ...base,
        source: "worker",
        ticketId: notice.ticketId,
        text: text.startsWith(prefix) ? text.slice(prefix.length) : text,
      },
    ];
  }
  if (notice.type === "inbox_answered" || notice.type === "inbox_dismissed") {
    return [
      {
        ...base,
        source: "inbox",
        inboxId: notice.inboxId,
        ticketId: notice.ticketId,
        text: userText(message.content),
      },
    ];
  }
  const reports = notice.type === "ticket_report" ? [notice] : notice.reports;
  const content = message.content;
  const parts =
    typeof content === "string"
      ? [content]
      : content.map((item) => (item.type === "text" ? item.text : ""));
  return reports.map((report, i) => {
    const { status, conversationId, answerEntryId, ticketId } = report;
    const part = parts.length === reports.length ? parts[i] : undefined;
    const text =
      part && i < reports.length - 1 && part.endsWith(REPORT_BLOCK_SEPARATOR)
        ? part.slice(0, -REPORT_BLOCK_SEPARATOR.length)
        : part;
    return {
      ...base,
      source: "report",
      ticketId,
      report: { status, conversationId, answerEntryId },
      text: text || `${ticketReportHeading(report)} (report unavailable)`,
    };
  });
}

function dispatch(
  args: ToolCall["arguments"] | undefined,
  entryId: number,
  at: number,
): Exchange | undefined {
  if (
    args?.action !== "send" ||
    typeof args.ticketId !== "string" ||
    typeof args.message !== "string"
  )
    return;
  return { entryId, at, source: "dispatch", ticketId: args.ticketId, text: args.message };
}

export function assistantText(message: Message): string {
  if (
    message.role !== "assistant" ||
    message.stopReason === "error" ||
    message.stopReason === "aborted"
  )
    return "";
  return message.content
    .flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text] : []))
    .join("\n\n");
}

export class ExchangeStream {
  readonly #parts: Exchange[] = [];
  readonly #sends = new Map<string, ToolCall["arguments"]>();
  readonly #events: Exchange[] = [];

  get pending(): boolean {
    return this.#parts.length > 0 || this.#sends.size > 0;
  }

  take(start: number): MemoryEvent[] {
    return this.#events.splice(0).map((event, i) => ({ ...event, id: start + i }));
  }

  #flush(before = Infinity): void {
    const parts = this.#parts.splice(0, this.#parts.filter((part) => part.entryId < before).length);
    const last = parts.at(-1);
    if (last) this.#events.push({ ...last, text: parts.map((part) => part.text).join("\n\n") });
  }

  push(entry: EntryRecord): void {
    const message = entry.model?.[0];
    if (CompactionEntry.is(entry)) {
      this.#flush(entry.head);
    } else if (AssistantEntry.is(entry) && message?.role === "assistant") {
      const text = assistantText(message);
      if (text)
        this.#parts.push({ entryId: entry.id, at: message.timestamp, source: "assistant", text });
      this.#sends.clear();
      for (const part of message.content) {
        if (
          part.type === "toolCall" &&
          part.name === "ticket" &&
          part.arguments.action === "send"
        ) {
          this.#sends.set(part.id, part.arguments);
        }
      }
      if (message.stopReason !== "toolUse") this.#flush();
    } else if (ToolResultEntry.is(entry) && message?.role === "toolResult") {
      const args = this.#sends.get(message.toolCallId);
      this.#sends.delete(message.toolCallId);
      const sends = (message.nestedCalls?.calls ?? []).flatMap((call) =>
        call.status === "ok" && call.name === "ticket" && call.arguments ? [call.arguments] : [],
      );
      if (args && !message.isError && message.toolName === "ticket") sends.push(args);
      for (const send of sends) {
        const event = dispatch(send, entry.id, message.timestamp);
        if (!event) continue;
        this.#flush();
        this.#events.push(event);
      }
    } else if (message?.role === "user") {
      this.#flush();
      this.#events.push(...incoming(entry, message));
    }
  }
}

export async function syncEvents(
  root: Conversation,
  index: MemoryIndex,
  invalidate: (from: number, entry: number) => Promise<void>,
  context: Context,
): Promise<void> {
  let { count, through } = index.position();
  const minEntryId = (through + 1) as EntryId;
  let stream = new ExchangeStream();
  let cursor: Cursor | undefined;
  let settled = through;
  const ready: MemoryEvent[] = [];
  const flush = () => {
    if (settled === through) return;
    index.replaceTail(count, ready, settled);
    count += ready.length;
    through = settled;
    ready.length = 0;
  };
  do {
    const page = await root.entries({ minEntryId, order: "ascending" }, 128, cursor, context);
    for (const entry of page.items) {
      if (entry.kind === ROUTER_RETRY_ENTRY_KIND || ResetEntry.is(entry)) {
        flush();
        const reset = ResetEntry.is(entry);
        const targets = new Set<number>(entry.edits?.map((edit) => edit.target));
        const from = reset ? 0 : index.countBefore(Math.min(...targets));
        const tail = reset
          ? []
          : [...index.read(from, count), ...stream.take(count)]
              .filter((event) => event.source !== "assistant" || !targets.has(event.entryId))
              .map((event, i) => ({ ...event, id: from + i }));
        await invalidate(from, entry.id);
        index.replaceTail(from, tail, entry.id);
        count = from + tail.length;
        through = entry.id;
        stream = new ExchangeStream();
      } else {
        stream.push(entry);
      }
      if (!stream.pending) {
        ready.push(...stream.take(count + ready.length));
        settled = entry.id;
      }
    }
    flush();
    cursor = page.next;
  } while (cursor !== undefined);
}
