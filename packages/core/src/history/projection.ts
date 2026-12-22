import type { Context } from "@earendil-works/chord/context";
import { contentText, type UserMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  CompactionEntry,
  type Conversation,
  type Cursor,
  type EntryId,
  type EntryRecord,
  ResetEntry,
  UserEntry,
} from "@earendil-works/pi-durable";
import {
  parseFilePart,
  parseNoticeData,
  parseTaskNotification,
  TASK_NOTIFICATION_ENTRY_KIND,
} from "@eevee/protocol";
import { NOTICE_ENTRY_KIND, ROUTER_RETRY_ENTRY_KIND, RouterDispatchEntry } from "../docs.ts";
import { MarkEntry } from "./marks.ts";
import type {
  HistoryActivity,
  HistoryUpdate,
  RouterHistoryEvent,
  RouterHistoryIndex,
} from "./records.ts";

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

function activityFor(entry: EntryRecord): HistoryActivity | undefined {
  const message = entry.model?.[0];
  if (!message) return;
  const base = { entryId: entry.id, at: message.timestamp };
  if (CompactionEntry.is(entry)) return { ...base, source: "compaction", text: "Compaction" };
  const task =
    entry.kind === TASK_NOTIFICATION_ENTRY_KIND ? parseTaskNotification(entry.data) : undefined;
  if (task) return { ...base, source: "task", text: task.command };
  if (
    message.role !== "assistant" ||
    message.stopReason === "error" ||
    message.stopReason === "aborted"
  )
    return;
  const calls = message.content.filter((part) => part.type === "toolCall");
  if (!calls[0]) return;
  return {
    ...base,
    source: "tool",
    text: calls.map((call) => call.name).join(", "),
    toolCallId: calls[0].id,
  };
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
    const last = page.items.at(-1);
    if (!last) break;
    const reset = page.items.findLastIndex((entry) => ResetEntry.is(entry));
    const entries = page.items.slice(reset + 1);
    const hidden = new Set<number>();
    for (const entry of entries) {
      if (entry.kind === ROUTER_RETRY_ENTRY_KIND)
        for (const edit of entry.edits ?? []) hidden.add(edit.target);
    }

    let start = reset < 0 ? count : 0;
    const tail: Exchange[] = [];
    if (start && hidden.size) {
      start = index.countBefore(Math.min(...hidden));
      for (const event of index.read(start, count)) {
        if (!hidden.has(event.entryId)) tail.push(event);
      }
    }
    const update: HistoryUpdate = {
      reset: reset >= 0,
      hidden: [...hidden],
      activity: [],
      marks: [],
    };
    for (const entry of entries) {
      if (hidden.has(entry.id)) continue;
      if (MarkEntry.is(entry)) {
        if (!hidden.has(entry.data.entryId)) update.marks.push(entry.data);
        continue;
      }
      tail.push(...projectExchanges(entry));
      const activity = activityFor(entry);
      if (activity) update.activity.push(activity);
    }
    const events = tail.map((event, i) => ({ ...event, id: start + i }));
    index.replaceTail(start, events, last.id, update);
    count = start + events.length;
    cursor = page.next;
  } while (cursor !== undefined);
}
