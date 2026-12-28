import { plainReply, type ReadReply, replyText } from "./genui/readable.ts";
import type { Translate } from "./i18n-core.ts";
import { userMessageText } from "./message-references.ts";
import { formatMessageTime, reduceSettledTranscript, type TranscriptItem } from "./transcript.ts";
import type { ReadEntries } from "./transcript-history.ts";

const PAGE = 500;

function localDate(at: number) {
  const date = new Date(at);
  const part = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${part(date.getMonth() + 1)}-${part(date.getDate())}`;
}

export function conversationMarkdown(
  items: readonly TranscriptItem[],
  t: Translate,
  read: ReadReply = plainReply,
): string {
  const messages = items.flatMap((item) => {
    if (item.kind !== "user" && item.kind !== "assistant") return [];
    const body =
      item.kind === "assistant" ? replyText(read, item).trim() : userMessageText(item, t);
    if (!body.trim()) return [];
    const time =
      item.at === undefined ? "" : ` · ${localDate(item.at)} ${formatMessageTime(item.at)}`;
    return [`**${t(item.kind === "user" ? "You" : "Router")}**${time}\n\n${body}`];
  });
  return messages.length ? `${messages.join("\n\n---\n\n")}\n` : "";
}

export async function readConversation(read: ReadEntries): Promise<readonly TranscriptItem[]> {
  const entries = [];
  let cursor: string | undefined;
  do {
    const page = await read({ order: "ascending", limit: PAGE, ...(cursor && { cursor }) });
    entries.push(...page.entries);
    cursor = page.nextCursor;
  } while (cursor);
  return reduceSettledTranscript(entries).finalItems;
}
