import type { Context } from "@earendil-works/chord/context";
import { contentText, type UserMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type Conversation,
  type Cursor,
  type EntryId,
  type EntryRecord,
  ResetEntry,
  UserEntry,
} from "@earendil-works/pi-durable";
import { parseFilePart, parseNoticeData } from "@eevee/protocol";
import { NOTICE_ENTRY_KIND, ROUTER_RETRY_ENTRY_KIND, RouterDispatchEntry } from "../docs.ts";
import type { RouterHistoryEvent, RouterHistoryIndex } from "./records.ts";

type Exchange = Omit<RouterHistoryEvent, "id">;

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
    return [
      {
        ...base,
        source: "worker",
        ticketId: notice.ticketId,
        workerId: notice.workerId,
        dispatchNo: notice.dispatchNo,
        text: notice.body,
      },
    ];
  }
  if (notice.type === "question_answered") {
    return [
      {
        ...base,
        source: "question",
        questionId: notice.questionId,
        ticketId: notice.ticketId,
        text: userText(message.content),
      },
    ];
  }
  return notice.reports.map((report) => {
    const { status, workerId, answerEntryId, ticketId } = report;
    return {
      ...base,
      source: "report",
      ticketId,
      workerId,
      dispatchNo: report.dispatchNo,
      report: { status, workerId, answerEntryId },
      text: report.body || status,
    };
  });
}

export function projectExchanges(entry: EntryRecord): Exchange[] {
  const message = entry.model?.[0];
  if (RouterDispatchEntry.is(entry)) {
    const { ticketId, workerId, dispatchNo, text, at } = entry.data;
    return [{ entryId: entry.id, source: "dispatch", ticketId, workerId, dispatchNo, text, at }];
  }
  if (AssistantEntry.is(entry) && message?.role === "assistant") {
    if (message.stopReason === "error" || message.stopReason === "aborted") return [];
    const text = contentText(message.content);
    return text.trim()
      ? [{ entryId: entry.id, at: message.timestamp, source: "assistant", text }]
      : [];
  }
  return message?.role === "user" ? incoming(entry, message) : [];
}

export async function syncEvents(
  root: Conversation,
  index: RouterHistoryIndex,
  context: Context,
): Promise<void> {
  const position = index.position();
  let count = position.count;
  const minEntryId = (position.through + 1) as EntryId;
  let cursor: Cursor | undefined;
  do {
    const page = await root.entries({ minEntryId, order: "ascending" }, 128, cursor, context);
    let start = count;
    let tail: Exchange[] = [];
    for (const entry of page.items) {
      if (ResetEntry.is(entry)) {
        start = 0;
        tail = [];
      } else if (entry.kind === ROUTER_RETRY_ENTRY_KIND && entry.edits?.length) {
        const targets = new Set<number>(entry.edits.map((edit) => edit.target));
        const from = Math.min(start, index.countBefore(Math.min(...targets)));
        tail = [...index.read(from, start), ...tail].filter(
          (event) => event.source !== "assistant" || !targets.has(event.entryId),
        );
        start = from;
      } else {
        tail.push(...projectExchanges(entry));
      }
    }
    const last = page.items.at(-1);
    if (last) {
      const events = tail.map((event, i) => ({ ...event, id: start + i }));
      index.replaceTail(start, events, last.id);
      count = start + events.length;
    }
    cursor = page.next;
  } while (cursor !== undefined);
}
