import type { Context } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  type Conversation,
  type Cursor,
  defineDoc,
  defineDocFamily,
  type EntryId,
  type EntryRecord,
  type Harness,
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
import { extractMarkdownRefs } from "./markdown-refs.ts";

const PAGE_SIZE = 200;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const EXCERPT_CHARS = 180;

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

type Location = { entryId: EntryId; index: number };
type Root = Pick<Conversation, "entries">;

const MentionCursor = defineDoc<{ through: number }>({
  kind: "eevee.ticket-mention-cursor",
  version: 1,
  scope: "session",
  initial: () => ({ through: 0 }),
  checkpointWhen: () => true,
});

const TicketLocations = defineDocFamily<{ locations: Location[] }, null>({
  kind: "eevee.ticket-mentions",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ locations: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

function collectLocations(entry: EntryRecord, additions: Map<string, Location[]>): void {
  const role = AssistantEntry.is(entry) ? "assistant" : UserEntry.is(entry) ? "user" : undefined;
  if (!role) return;
  for (const [index, message] of (entry.model ?? []).entries()) {
    if (message.role !== role) continue;
    if (
      message.role === "assistant" &&
      (message.stopReason === "error" || message.stopReason === "aborted")
    )
      continue;
    const text = extractContentText(message.content);
    const { body, annotations } =
      role === "user" ? splitAnnotations(text) : { body: text, annotations: [] };
    if (!annotations.length && !body.includes("tk-")) continue;
    const ids = new Set<string>();
    for (const { source } of annotations) {
      if (source && "ticketId" in source && source.ticketId) ids.add(source.ticketId);
    }
    for (const ref of extractMarkdownRefs(body, message.role)) {
      if (ref.kind === "ticket") ids.add(ref.ticketId);
    }
    for (const id of ids) {
      const locations = additions.get(id) ?? [];
      locations.push({ entryId: entry.id, index });
      additions.set(id, locations);
    }
  }
}

async function updateIndex(harness: Harness, root: Root, context: Context): Promise<void> {
  const through = (await harness.snapshot(MentionCursor, context))?.through ?? 0;
  const query = { order: "ascending", minEntryId: (through + 1) as EntryId } as const;
  let cursor: Cursor | undefined;
  let last = through;
  do {
    const page = await root.entries(query, PAGE_SIZE, cursor, context);
    cursor = page.next;
    last = page.items.at(-1)?.id ?? last;
    const additions = new Map<string, Location[]>();
    for (const entry of page.items) collectLocations(entry, additions);
    if (last === through || (!additions.size && cursor !== undefined)) continue;
    await harness.commit(async (tx) => {
      const progress = await tx.doc(MentionCursor);
      if (last <= progress.through) return;
      if (additions.size) {
        const board = await tx.doc(TicketsDoc);
        for (const { id } of board.tickets) {
          const locations = additions.get(id);
          if (!locations) continue;
          const doc = await tx.doc(TicketLocations, id, null);
          for (const location of locations) {
            if (location.entryId > progress.through) doc.locations.push(location);
          }
        }
      }
      progress.through = last;
    }, context);
  } while (cursor !== undefined);
}

function userExcerpt(text: string, ticketId: string): string {
  const { annotations, body } = splitAnnotations(text);
  return (
    summarizeText(body) ||
    summarizeText(
      annotations
        .filter(({ source }) => source && "ticketId" in source && source.ticketId === ticketId)
        .map((item) => item.feedback?.trim() || item.excerpt)
        .filter(Boolean)
        .join(" · "),
    )
  );
}

export async function listTicketMentions(
  harness: Harness,
  root: Root,
  ticketId: string,
  options: TicketMentionsQuery = {},
  context: Context,
): Promise<TicketMentionsResponse> {
  const board = await harness.snapshot(TicketsDoc, context);
  if (!board?.tickets.some((ticket) => ticket.id === ticketId)) {
    throw new ProjectError("ticket_not_found", `Unknown Ticket ${ticketId}.`);
  }
  if (options.before !== undefined && options.before <= 1) return { mentions: [], more: false };
  await updateIndex(harness, root, context);
  const locations = (await harness.snapshot(TicketLocations, ticketId, context))?.locations ?? [];
  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_LIMIT, MAX_LIMIT));
  const mentions: TicketMention[] = [];
  let entry: EntryRecord | undefined;
  for (let i = locations.length - 1; i >= 0; i--) {
    const location = locations[i];
    if (!location || (options.before !== undefined && location.entryId >= options.before)) continue;
    const { entryId, index } = location;
    if (entry?.id !== entryId) {
      if (mentions.length >= limit)
        return { mentions, more: true, nextBefore: mentions.at(-1)?.entryId };
      [entry] = (
        await root.entries({ minEntryId: entryId, maxEntryId: entryId }, 1, undefined, context)
      ).items;
    }
    const message = entry?.model?.[index];
    if (message?.role !== "assistant" && message?.role !== "user") continue;
    const text = extractContentText(message.content);
    mentions.push({
      entryId,
      conversationId: ROOT_CONVERSATION_ID,
      key: `${entryId}:${index}`,
      role: message.role,
      excerpt: message.role === "user" ? userExcerpt(text, ticketId) : summarizeText(text),
      ...(typeof message.timestamp === "number" && { at: message.timestamp }),
    });
  }
  return { mentions, more: false };
}
