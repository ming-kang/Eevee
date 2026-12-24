import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import {
  parseWithSchema,
  type TreePage,
  type TreeQuery,
  TreeQuerySchema,
  type TreeRow,
} from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { periodRange } from "./browse.ts";
import { centeredExcerpt } from "./excerpt.ts";
import type { RouterHistoryIndex, TreeEntry } from "./records.ts";

type Readable = (reply: string) => string;

function treeRow(entry: TreeEntry, readable: Readable, query?: string): TreeRow {
  const text = entry.source === "assistant" ? readable(entry.text) : entry.text;
  return {
    entryId: entry.entryId,
    at: entry.at,
    source: entry.source,
    preview: centeredExcerpt(text, query, 240).trim(),
    marks: entry.marks ?? [],
    ...("ticketId" in entry && { ticketId: entry.ticketId }),
    ...("workerId" in entry && { workerId: entry.workerId }),
    ...("questionId" in entry && { questionId: entry.questionId }),
    ...("toolCallId" in entry && { toolCallId: entry.toolCallId }),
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
    query,
  } = parseWithSchema(TreeQuerySchema, input, "TreeQuery");
  if ([before, after, around].filter((x) => x !== undefined).length > 1)
    throw new ProjectError("invalid_request", "Use only one of before, after or around.");
  const filter = { mode, query: query?.trim(), ...periodRange(date), limit: limit + 1 };
  const byEntry = (rows: TreeEntry[]) => [...Map.groupBy(rows, (row) => row.entryId).values()];
  const earlier =
    after === undefined
      ? byEntry(index.tree({ ...filter, before: around !== undefined ? around + 1 : before }))
      : [];
  const later =
    after !== undefined || around !== undefined
      ? byEntry(index.tree({ ...filter, after: around ?? after }))
      : [];
  const nOlder = Math.min(earlier.length, Math.max(Math.ceil(limit / 2), limit - later.length));
  const nNewer = Math.min(later.length, limit - nOlder);
  const rows = [...later.slice(0, nNewer).reverse(), ...earlier.slice(0, nOlder)];
  return {
    conversationId: ROOT_CONVERSATION_ID,
    rows: rows.flat().map((entry) => treeRow(entry, readable, filter.query)),
    older: after !== undefined || earlier.length > nOlder,
    newer: before !== undefined || later.length > nNewer,
  };
}
