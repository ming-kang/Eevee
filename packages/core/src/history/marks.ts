import type { Context } from "@earendil-works/chord/context";
import {
  defineDoc,
  type EntryId,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  type Actor,
  deepEqualJson,
  type HistoryMark,
  isHistoryMessage,
  type MarkRequest,
  MarkRequestSchema,
  parseEeveeRef,
  parseWithSchema,
} from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { projectExchanges } from "./projection.ts";
import type {
  HistoryHit,
  MarksFilter,
  RouterHistoryIndex,
  RouterHistoryQuery,
  TreeEntry,
  TreeSlice,
} from "./records.ts";
import { searchTerms } from "./text.ts";
import { latestReset } from "./visibility.ts";

export type StoredMark = {
  text: string;
  references: number[];
};

export type MarksState = {
  byEntry: Record<string, Record<string, StoredMark>>;
};

export const MarksDoc = defineDoc<MarksState>({
  kind: "eevee.marks",
  version: 1,
  scope: "session",
  initial: () => ({ byEntry: {} }),
  checkpointWhen: () => true,
});

export function messageId(uri: string) {
  const ref = parseEeveeRef(uri);
  if (ref?.kind !== "message")
    throw new ProjectError("invalid_request", "Use a message URI such as eevee:m-42.");
  return ref.entryId;
}

function authorOrder(a: string, b: string): number {
  return a < b ? 1 : a > b ? -1 : 0;
}

export function marksForEntry(state: MarksState, entryId: number): HistoryMark[] | undefined {
  const byAuthor = state.byEntry[String(entryId)];
  if (!byAuthor) return undefined;
  const marks = Object.keys(byAuthor)
    .sort(authorOrder)
    .map((author) => {
      const stored = byAuthor[author];
      return {
        author: author as Actor,
        text: stored?.text ?? "",
        references: [...(stored?.references ?? [])],
      };
    });
  return marks.length ? marks : undefined;
}

async function requireVisibleMessage(
  tx: Pick<Tx, "entry">,
  resetFrom: number,
  id: number,
): Promise<void> {
  const entry = await tx.entry(id as EntryId);
  if (
    !entry ||
    entry.conversationId !== ROOT_CONVERSATION_ID ||
    entry.id <= resetFrom ||
    !projectExchanges(entry).some(isHistoryMessage)
  ) {
    throw new ProjectError("invalid_request", `No such Router message: eevee:m-${id}.`);
  }
}

export async function setMark(
  host: Pick<Harness, "commit">,
  author: Actor,
  input: MarkRequest,
  context: Context,
): Promise<HistoryMark[]> {
  const { entryId, text, references, remove, expected } = parseWithSchema(
    MarkRequestSchema,
    input,
    "MarkRequest",
  );
  if (remove && (text !== undefined || references !== undefined))
    throw new ProjectError("invalid_request", "Remove a mark without text or references.");
  const related = [...new Set(references)].filter((id) => id !== entryId);
  const value = { text: text?.trim() ?? "", references: related };

  return host.commit(async (tx) => {
    const resetFrom = await latestReset(tx, Math.min(entryId, ...related));
    await requireVisibleMessage(tx, resetFrom, entryId);
    for (const id of related) await requireVisibleMessage(tx, resetFrom, id);
    const doc = await tx.doc(MarksDoc);
    const key = String(entryId);
    const byAuthor = doc.byEntry[key];
    if (expected !== undefined && !deepEqualJson(expected, byAuthor?.[author] ?? null))
      throw new ProjectError(
        "revision_conflict",
        "Mark changed; reload the message and try again.",
      );
    if (remove) {
      if (byAuthor) {
        delete byAuthor[author];
        if (Object.keys(byAuthor).length === 0) delete doc.byEntry[key];
      }
    } else {
      doc.byEntry[key] = { ...byAuthor, [author]: value };
    }
    return marksForEntry(doc, entryId) ?? [];
  }, context);
}

function attachMarks<T extends TreeEntry>(row: T, state: MarksState): T {
  if (!isHistoryMessage(row)) return row;
  return { ...row, marks: marksForEntry(state, row.entryId) ?? [] };
}

function filterQuery<Q extends { marked?: boolean; query?: string }>(
  query: Q,
  state: MarksState,
): Q & MarksFilter {
  const terms = searchTerms(query.query);
  if (!query.marked && !terms.length) return query;
  const byEntry = Object.entries(state.byEntry);
  return {
    ...query,
    ...(query.marked
      ? {
          markedIds: byEntry.map(([id]) => Number(id)),
        }
      : {}),
    ...(terms.length
      ? {
          markNeedles: terms.map((needle) =>
            byEntry
              .filter(([, byAuthor]) =>
                Object.values(byAuthor).some((mark) => mark.text.toLowerCase().includes(needle)),
              )
              .map(([id]) => Number(id)),
          ),
        }
      : {}),
  };
}

export function marksIndexView(index: RouterHistoryIndex, state: MarksState): RouterHistoryIndex {
  return {
    position: () => index.position(),
    replaceTail: (start, events, through, update) =>
      index.replaceTail(start, events, through, update),
    byEntry: (entryId) => index.byEntry(entryId),
    following: (id, limit) => index.following(id, limit),
    calendar: (unit, filter) => index.calendar(unit, filterQuery(filter, state)),
    search: (query: RouterHistoryQuery): HistoryHit[] =>
      index
        .search(filterQuery(query, state))
        .map((hit) => ({ ...hit, marks: marksForEntry(state, hit.entryId) })),
    treeDays: (query) => index.treeDays(filterQuery(query, state)),
    tree: (query: TreeSlice): TreeEntry[][] =>
      index
        .tree(filterQuery(query, state))
        .map((group) => group.map((row) => attachMarks(row, state))),
    turns: (query) => index.turns(query),
    close: () => {},
  };
}
