import type { Context } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  type Conversation,
  type Cursor,
  type DocumentReader,
  type EntryId,
  ROOT_CONVERSATION_ID,
  UserEntry,
} from "@earendil-works/pi-durable";
import {
  clipText,
  extractContentText,
  splitAnnotations,
  type TicketMention,
  type TicketMentionsQuery,
  type TicketMentionsResponse,
} from "@eevee/protocol";
import { TicketsDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";

const PAGE_SIZE = 200;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_SCAN_ENTRIES = 2_000;
const EXCERPT_CHARS = 180;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function summarizeText(text: string): string {
  const plain = text
    .replace(/<(?:file|ticket) [^\n>]*>[\s\S]*?<\/(?:file|ticket)>/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~#>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clipText(plain, EXCERPT_CHARS);
}

export async function listTicketMentions(
  reader: DocumentReader,
  root: Pick<Conversation, "entries">,
  ticketId: string,
  options: TicketMentionsQuery = {},
  context: Context,
): Promise<TicketMentionsResponse> {
  const board = await reader.snapshot(TicketsDoc, context);
  if (!board?.tickets.some((ticket) => ticket.id === ticketId)) {
    throw new ProjectError("ticket_not_found", `Unknown Ticket ${ticketId}.`);
  }
  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_LIMIT, MAX_LIMIT));
  const linkPattern = new RegExp(`eevee:${escapeRegex(ticketId)}(?![a-z0-9-])`);
  const envelopePattern = new RegExp(`<ticket\\b[^>]*\\bid="${escapeRegex(ticketId)}"`);
  const mentions: TicketMention[] = [];
  let cursor: Cursor | undefined;
  let scanned = 0;
  let oldestSeen: number | undefined;
  const maxEntryId =
    options.before !== undefined && options.before > 1
      ? ((options.before - 1) as EntryId)
      : undefined;
  if (options.before !== undefined && options.before <= 1) {
    return { mentions: [], more: false };
  }

  do {
    const page = await root.entries(
      { order: "descending", ...(maxEntryId !== undefined && { maxEntryId }) },
      PAGE_SIZE,
      cursor,
      context,
    );
    for (const entry of page.items) {
      scanned += 1;
      oldestSeen = entry.id;
      const messages = entry.model ?? [];
      if (AssistantEntry.is(entry)) {
        for (let index = messages.length - 1; index >= 0; index--) {
          const message = messages[index];
          if (
            message?.role !== "assistant" ||
            message.stopReason === "error" ||
            message.stopReason === "aborted"
          ) {
            continue;
          }
          const text = extractContentText(message.content);
          if (!text.trim() || !linkPattern.test(text)) continue;
          if (mentions.length >= limit) {
            return { mentions, more: true, nextBefore: mentions.at(-1)?.entryId };
          }
          mentions.push({
            entryId: entry.id,
            conversationId: ROOT_CONVERSATION_ID,
            key: `${entry.id}:${index}`,
            role: "assistant",
            excerpt: summarizeText(text),
            ...(typeof message.timestamp === "number" && { at: message.timestamp }),
          });
        }
      } else if (UserEntry.is(entry)) {
        for (let index = messages.length - 1; index >= 0; index--) {
          const message = messages[index];
          if (message?.role !== "user") continue;
          const raw = extractContentText(message.content);
          const { annotations, body } = splitAnnotations(raw);
          const matchedAnnotations = annotations.filter(
            (item) =>
              item.source !== undefined &&
              "ticketId" in item.source &&
              item.source.ticketId === ticketId,
          );
          if (
            !matchedAnnotations.length &&
            !envelopePattern.test(body) &&
            !linkPattern.test(body)
          ) {
            continue;
          }
          if (mentions.length >= limit) {
            return { mentions, more: true, nextBefore: mentions.at(-1)?.entryId };
          }
          const excerpt =
            summarizeText(body) ||
            summarizeText(
              matchedAnnotations
                .map((item) => item.feedback?.trim() || item.excerpt)
                .filter(Boolean)
                .join(" · "),
            );
          mentions.push({
            entryId: entry.id,
            conversationId: ROOT_CONVERSATION_ID,
            key: `${entry.id}:${index}`,
            role: "user",
            excerpt,
            ...(typeof message.timestamp === "number" && { at: message.timestamp }),
          });
        }
      }
      if (scanned >= MAX_SCAN_ENTRIES) {
        return {
          mentions,
          more: oldestSeen !== undefined && oldestSeen > 1,
          ...(oldestSeen !== undefined && oldestSeen > 1 && { nextBefore: oldestSeen }),
        };
      }
    }
    cursor = page.next;
  } while (cursor !== undefined);

  return { mentions, more: false };
}
