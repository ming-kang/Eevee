import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import {
  isHistoryMessage,
  isTreeSearch,
  parseWithSchema,
  type RouterCalendar,
  type RouterCalendarQuery,
  RouterCalendarQuerySchema,
  type TreePage,
  type TreeQuery,
  TreeQuerySchema,
  type TreeRow,
  type TreeToolSummary,
} from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { periodRange } from "./browse.ts";
import { centeredExcerpt, userTextForPreview } from "./excerpt.ts";
import type { RouterHistoryIndex, TreeEntry } from "./records.ts";

type Readable = (reply: string) => string;

function toolPreview(tools: readonly TreeToolSummary[], query?: string): string {
  const text = tools
    .map((tool) => (tool.preview ? `${tool.name} ${tool.preview}` : tool.name))
    .join("\n");
  return centeredExcerpt(text, query, 240).trim();
}

function treeRow(entry: TreeEntry, readable: Readable, reading: boolean, query?: string): TreeRow {
  const user =
    entry.source === "user"
      ? userTextForPreview(entry.text, entry.annotations, reading)
      : undefined;
  const text = entry.source === "assistant" ? readable(entry.text) : (user?.body ?? entry.text);
  const preview =
    entry.source === "tool" && entry.tools?.length
      ? toolPreview(entry.tools, query)
      : centeredExcerpt(text, query, 240).trim();
  const quote =
    user?.quote && !reading ? centeredExcerpt(user.quote, query, 240).trim() : user?.quote;
  return {
    entryId: entry.entryId,
    at: entry.at,
    source: entry.source,
    preview,
    ...(reading && isHistoryMessage(entry) && { text }),
    ...(quote ? { quote } : {}),
    ...("imageCount" in entry && { imageCount: entry.imageCount }),
    ...(entry.tools?.length ? { tools: entry.tools } : {}),
    marks: entry.marks ?? [],
    ...("ticketId" in entry && { ticketId: entry.ticketId }),
    ...("workerId" in entry && { workerId: entry.workerId }),
    ...("questionId" in entry && { questionId: entry.questionId }),
    ...("toolCallId" in entry && { toolCallId: entry.toolCallId }),
  };
}

export function readCalendar(
  index: RouterHistoryIndex,
  input: RouterCalendarQuery,
): RouterCalendar {
  const {
    month,
    mode = "dialogue",
    query,
    source,
    marked,
  } = parseWithSchema(RouterCalendarQuerySchema, input, "RouterCalendarQuery");
  return {
    conversationId: ROOT_CONVERSATION_ID,
    days: index.treeDays({ mode, query: query?.trim(), source, marked, ...periodRange(month) }),
  };
}

export function readTree(
  index: RouterHistoryIndex,
  input: TreeQuery,
  readable: Readable = (reply) => reply,
): TreePage {
  const {
    before,
    after,
    around,
    limit = 50,
    date,
    mode = "dialogue",
    source,
    marked,
    query,
  } = parseWithSchema(TreeQuerySchema, input, "TreeQuery");
  if ([before, after, around].filter((x) => x !== undefined).length > 1)
    throw new ProjectError("invalid_request", "Use only one of before, after or around.");
  const reading = !isTreeSearch(input);
  const filter = {
    mode,
    dialogueTools: reading && mode === "dialogue",
    source,
    marked,
    query: query?.trim(),
    ...periodRange(date),
    limit: limit + 1,
  };
  const earlier: TreeEntry[][] =
    after === undefined
      ? index.tree({ ...filter, before: around !== undefined ? around + 1 : before })
      : [];
  const later: TreeEntry[][] =
    after !== undefined || around !== undefined
      ? index.tree({ ...filter, after: around ?? after })
      : [];
  const nOlder = Math.min(earlier.length, Math.max(Math.ceil(limit / 2), limit - later.length));
  const nNewer = Math.min(later.length, limit - nOlder);
  const rows = [...later.slice(0, nNewer).toReversed(), ...earlier.slice(0, nOlder)].flat();
  return {
    conversationId: ROOT_CONVERSATION_ID,
    rows: rows.map((entry) => treeRow(entry, readable, reading, filter.query)),
    older: after !== undefined || earlier.length > nOlder,
    newer: before !== undefined || later.length > nNewer,
  };
}
