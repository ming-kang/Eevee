import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import {
  parseWithSchema,
  QuestionId,
  TicketId,
  type TreePage,
  type TreeQuery,
  TreeQuerySchema,
  type TreeRow,
} from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { periodRange } from "./browse.ts";
import { centeredExcerpt } from "./excerpt.ts";
import type { RouterHistoryIndex, TreeEntry } from "./records.ts";

function treeRow(entry: TreeEntry, query?: string): TreeRow {
  return {
    entryId: entry.entryId,
    at: entry.at,
    source: entry.source,
    preview: centeredExcerpt(entry.text, query, 240).replace(/\s+/g, " ").trim(),
    marks: entry.marks ?? [],
    ...("ticketId" in entry && TicketId.is(entry.ticketId) && { ticketId: entry.ticketId }),
    ...("questionId" in entry &&
      QuestionId.is(entry.questionId) && { questionId: entry.questionId }),
    ...("toolCallId" in entry && { toolCallId: entry.toolCallId }),
  };
}

export function readTree(index: RouterHistoryIndex, input: TreeQuery): TreePage {
  const {
    before,
    after,
    around,
    limit = 50,
    date,
    mode = "dialogue",
    query,
  } = parseWithSchema(TreeQuerySchema, input, "TreeQuery");
  if ([before, after, around].filter((x) => x !== undefined).length > 1)
    throw new ProjectError("invalid_message", "Use only one of before, after or around.");
  const filter = { mode, query: query?.trim(), ...periodRange(date), limit: limit + 1 };
  const earlier =
    after === undefined
      ? index.tree({ ...filter, before: around !== undefined ? around + 1 : before })
      : [];
  const later =
    after !== undefined || around !== undefined
      ? index.tree({ ...filter, after: around ?? after })
      : [];
  const nOlder = Math.min(earlier.length, Math.max(Math.ceil(limit / 2), limit - later.length));
  const nNewer = Math.min(later.length, limit - nOlder);
  const rows = [...later.slice(0, nNewer).reverse(), ...earlier.slice(0, nOlder)];
  return {
    conversationId: ROOT_CONVERSATION_ID,
    rows: rows.map((entry) => treeRow(entry, filter.query)),
    older: after !== undefined || earlier.length > nOlder,
    newer: before !== undefined || later.length > nNewer,
  };
}
