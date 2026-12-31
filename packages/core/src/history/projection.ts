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
import {
  extractContentText,
  formatEeveeRef,
  isCompactionEntry,
  isImageAttachment,
  parseCompaction,
  parseTaskNotification,
  type RouterInputData,
  routerInputData,
  TASK_NOTIFICATION_ENTRY_KIND,
  type WorkerReplyNoticeData,
} from "@eevee/protocol";
import { NoticeEntry, RouterDispatchEntry } from "../docs.ts";
import { historyImages } from "../markdown-refs.ts";
import type {
  HistoryActivity,
  HistoryUpdate,
  RouterHistoryEvent,
  RouterHistoryIndex,
} from "./records.ts";
import { activityText, summarizeToolCall } from "./tool-summary.ts";

type Exchange = Omit<RouterHistoryEvent, "id">;

function userContent(content: UserMessage["content"]) {
  if (typeof content === "string") return { text: content };
  const parts: string[] = [];
  let imageCount = 0;
  for (const part of content) {
    if (part.type === "image") {
      imageCount++;
      continue;
    }
    parts.push(part.text);
  }
  return { text: parts.join("\n"), ...(imageCount && { imageCount }) };
}

export function originalInput(input: RouterInputData) {
  const files = input.files ?? input.attachments ?? [];
  const imageCount = files.filter(isImageAttachment).length;
  const references = files.map((file) => {
    if (file.kind === "asset") return `[file: ${file.name} · eevee:asset/${file.assetId}]`;
    if (file.kind === "local") return `[local: ${file.path}]`;
    const reference = formatEeveeRef({ kind: "file", workspace: file.workspace, path: file.path });
    return `[file: ${file.path} · ${reference}]`;
  });
  const text = [input.text, ...references].filter(Boolean).join("\n");
  return {
    text,
    annotations: input.annotations ?? [],
    ...(files.length && { bodyEnd: input.text.length, files }),
    ...(imageCount && { imageCount }),
  };
}

function incoming(entry: EntryRecord, message: UserMessage): Exchange[] {
  const base = { entryId: entry.id, at: message.timestamp };
  const input = routerInputData(entry);
  if (input) return [{ ...base, source: "user", ...originalInput(input) }];
  if (UserEntry.is(entry)) {
    const content = userContent(message.content);
    return content.text.trim() || content.imageCount
      ? [{ ...base, source: "user", ...content }]
      : [];
  }
  if (!NoticeEntry.is(entry)) return [];
  const notice = entry.data;
  if (!notice) return [];
  if (notice.type === "ticket_message") {
    return [
      {
        ...base,
        source: "worker",
        ticketId: notice.ticketId,
        workerId: notice.workerId,
        text: notice.body,
      },
      ...(notice.replies ?? []).map((reply) => replyExchange(base, reply)),
    ];
  }
  if (notice.type === "question_answered") {
    return [
      {
        ...base,
        source: "question",
        questionId: notice.questionId,
        ticketId: notice.ticketId,
        ...userContent(message.content),
      },
    ];
  }
  if (notice.type === "ticket_update") return [];
  return notice.replies.map((reply) => replyExchange(base, reply));
}

function replyExchange(
  base: { entryId: EntryId; at: number },
  reply: WorkerReplyNoticeData,
): Exchange {
  const { status, workerId, answerEntryId, ticketId } = reply;
  return {
    ...base,
    source: "reply",
    ticketId,
    workerId,
    reply: { status, workerId, answerEntryId },
    text: reply.body || status,
  };
}

export function projectExchanges(entry: EntryRecord): Exchange[] {
  const message = entry.model?.[0];
  if (RouterDispatchEntry.is(entry)) {
    const { ticketId, workerId, text, at } = entry.data;
    return [{ entryId: entry.id, source: "dispatch", ticketId, workerId, text, at }];
  }
  if (AssistantEntry.is(entry) && message?.role === "assistant") {
    if (message.stopReason === "error" || message.stopReason === "aborted") return [];
    const text = contentText(message.content);
    if (!text.trim()) return [];
    const imageRefs = historyImages(text);
    return [
      {
        entryId: entry.id,
        at: message.timestamp,
        source: "assistant",
        text,
        ...(imageRefs.length && { imageCount: imageRefs.length, imageRefs }),
      },
    ];
  }
  return message?.role === "user" ? incoming(entry, message) : [];
}

function activitiesFor(entry: EntryRecord): HistoryActivity[] {
  const message = entry.model?.[0];
  if (!message) return [];
  const base = { entryId: entry.id, at: message.timestamp };
  if (isCompactionEntry(entry)) {
    const summary = parseCompaction(extractContentText(message.content));
    const searchText = activityText(
      [
        summary.text,
        ...summary.sections.map((section) => section.text),
        ...(summary.files?.paths ?? []),
      ].join("\n"),
      65536,
    );
    return [
      { ...base, source: "compaction", text: searchText.slice(0, 240) || "Compaction", searchText },
    ];
  }
  const task =
    entry.kind === TASK_NOTIFICATION_ENTRY_KIND ? parseTaskNotification(entry.data) : undefined;
  if (task) return [{ ...base, source: "task", text: activityText(task.command) }];
  if (message.role !== "assistant") return [];
  const recordOnly = message.stopReason === "error" || Boolean(message.errorMessage);
  return message.content
    .filter((part) => part.type === "toolCall")
    .map((call) => {
      const { tool, searchText } = summarizeToolCall(call);
      if (recordOnly) tool.recordOnly = true;
      return {
        ...base,
        source: "tool",
        text: tool.name,
        toolCallId: tool.id,
        tools: [tool],
        searchText,
      };
    });
}

export async function syncEvents(
  root: Pick<Conversation, "entries">,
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
    const start = reset >= 0 ? 0 : count;
    const tail: Exchange[] = [];
    const update: HistoryUpdate = { reset: reset >= 0, activity: [] };
    for (const entry of entries) {
      tail.push(...projectExchanges(entry));
      update.activity.push(...activitiesFor(entry));
    }
    const events = tail.map((event, i) => ({ ...event, id: start + i }));
    index.replaceTail(start, events, last.id, update);
    count = start + events.length;
    cursor = page.next;
  } while (cursor !== undefined);
}
