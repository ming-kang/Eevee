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
  type HistoryMark,
  isHistoryMessage,
  type MarkRequest,
  MarkRequestSchema,
  parseEeveeRef,
  parseWithSchema,
} from "@eevee/protocol";
import { ROUTER_RETRY_ENTRY_KIND } from "../docs.ts";
import { ProjectError } from "../errors.ts";
import { projectExchanges } from "./projection.ts";
import type {
  HistoryHit,
  RouterHistoryFilter,
  RouterHistoryIndex,
  RouterHistoryQuery,
  TreeEntry,
  TreeSlice,
} from "./records.ts";
import { searchTerms } from "./text.ts";

export type StoredMark = {
  text: string;
  references: number[];
};

export type MarksState = {
  byEntry: Record<string, Record<string, StoredMark>>;
  hidden: Record<string, true>;
  resetFrom: number;
};

export const MarksDoc = defineDoc<MarksState>({
  kind: "eevee.marks",
  version: 1,
  scope: "session",
  initial: () => ({ byEntry: {}, hidden: {}, resetFrom: 0 }),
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
        references: (stored?.references ?? []).filter((id) => !state.hidden[String(id)]),
      };
    });
  return marks.length ? marks : undefined;
}

async function requireVisibleMessage(
  tx: Pick<Tx, "entry">,
  state: MarksState,
  hidden: ReadonlySet<number>,
  id: number,
): Promise<void> {
  const entry = await tx.entry(id as EntryId);
  if (
    !entry ||
    entry.conversationId !== ROOT_CONVERSATION_ID ||
    entry.id <= state.resetFrom ||
    hidden.has(entry.id) ||
    state.hidden[String(id)] ||
    !projectExchanges(entry).some(isHistoryMessage)
  ) {
    throw new ProjectError("invalid_request", `No such Router message: eevee:m-${id}.`);
  }
}

export async function setMark(
  host: Pick<Harness, "commit">,
  _access: unknown,
  author: Actor,
  input: MarkRequest,
  context: Context,
): Promise<void> {
  const { entryId, text, references, remove } = parseWithSchema(
    MarkRequestSchema,
    input,
    "MarkRequest",
  );
  if (remove && (text !== undefined || references !== undefined))
    throw new ProjectError("invalid_request", "Remove a mark without text or references.");
  const related = [...new Set(references)].filter((id) => id !== entryId);
  const value = { text: text?.trim() ?? "", references: related };

  await host.commit(async (tx) => {
    const doc = await tx.doc(MarksDoc);
    const recent = await tx.scanEntries(
      { conversationId: ROOT_CONVERSATION_ID, order: "descending" },
      128,
    );
    const hidden = new Set<number>();
    for (const entry of recent.items) {
      if (entry.kind === ROUTER_RETRY_ENTRY_KIND)
        for (const edit of entry.edits ?? []) hidden.add(edit.target);
    }
    await requireVisibleMessage(tx, doc, hidden, entryId);
    for (const id of related) await requireVisibleMessage(tx, doc, hidden, id);
    const key = String(entryId);
    if (remove) {
      const byAuthor = doc.byEntry[key];
      if (byAuthor) {
        delete byAuthor[author];
        if (Object.keys(byAuthor).length === 0) delete doc.byEntry[key];
      }
    } else {
      doc.byEntry[key] = { ...(doc.byEntry[key] ?? {}), [author]: value };
    }
  }, context);
}

export async function cleanMarksForHistory(
  tx: Pick<Tx, "doc">,
  hidden: readonly number[],
  resetFrom: number | undefined,
): Promise<void> {
  const doc = await tx.doc(MarksDoc);
  if (resetFrom !== undefined) {
    doc.byEntry = {};
    doc.hidden = {};
    doc.resetFrom = resetFrom;
  }
  for (const id of hidden) {
    doc.hidden[String(id)] = true;
    delete doc.byEntry[String(id)];
  }
}

function attachMarks<T extends TreeEntry>(row: T, state: MarksState): T {
  if (!isHistoryMessage(row)) return row;
  return { ...row, marks: marksForEntry(state, row.entryId) ?? [] };
}

function filterQuery<Q extends RouterHistoryFilter & Partial<TreeSlice>>(
  query: Q,
  state: MarksState,
): Q & RouterHistoryFilter {
  const terms = searchTerms(query.query);
  const byEntry = Object.entries(state.byEntry);
  return {
    ...query,
    ...(query.marked || query.mode === "marked"
      ? {
          markedIds: byEntry.filter(([id]) => !state.hidden[id]).map(([id]) => Number(id)),
        }
      : {}),
    ...(terms.length
      ? {
          markNeedles: terms.map((needle) =>
            byEntry
              .filter(
                ([id, byAuthor]) =>
                  !state.hidden[id] &&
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
    tree: (query: TreeSlice): TreeEntry[][] =>
      index
        .tree(filterQuery(query, state))
        .map((group) => group.map((row) => attachMarks(row, state))),
    close: () => {},
  };
}
