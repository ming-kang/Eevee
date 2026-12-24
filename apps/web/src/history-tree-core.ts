import {
  isHistoryMessage,
  MARK_REFERENCE_LIMIT,
  plainText,
  type TreePage,
  type TreeQuery,
  type TreeRow,
} from "@eevee/protocol";
import type { MessageFocus } from "./quote.ts";

export type MarkDraft = {
  target: TreeRow;
  text: string;
  references: number[];
};

export function editMark(target: TreeRow): MarkDraft {
  const current = target.marks.find((mark) => mark.author === "user");
  return { target, text: current?.text ?? "", references: current?.references ?? [] };
}

export function canLink(draft: MarkDraft, row: TreeRow) {
  return (
    isHistoryMessage(row) &&
    draft.target.entryId !== row.entryId &&
    (draft.references.length < MARK_REFERENCE_LIMIT || draft.references.includes(row.entryId))
  );
}

export function toggleReference(draft: MarkDraft, row: TreeRow): MarkDraft {
  if (!canLink(draft, row)) return draft;
  const id = row.entryId;
  const ids = draft.references;
  return {
    ...draft,
    references: ids.includes(id) ? ids.filter((entryId) => entryId !== id) : [...ids, id],
  };
}

export function treePreview({ source, preview }: Pick<TreeRow, "source" | "preview">) {
  if (source === "tool" || source === "task") return preview;
  return plainText(preview) || preview;
}

export function treeFocus(row: TreeRow, conversationId: number): MessageFocus {
  let key = `${row.entryId}:0`;
  if (row.toolCallId) key = `tool:${key}:${row.toolCallId}`;
  if (row.questionId) key = `question:${row.questionId}`;
  return { kind: "message", key, conversationId };
}

function treeDate(at: number) {
  const date = new Date(at);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((n) => String(n).padStart(2, "0"))
    .join("-");
}

export function treeGroups(rows: TreeRow[], folded: ReadonlySet<string>) {
  const visible: TreeRow[] = [];
  const months = Array.from(
    Map.groupBy(rows, (row) => treeDate(row.at).slice(0, 7)),
    ([month, entries]) => {
      const days = Array.from(
        Map.groupBy(entries, (row) => treeDate(row.at)),
        ([date, items]) => {
          if (!folded.has(month) && !folded.has(date)) visible.push(...items);
          return { date, items };
        },
      );
      return { month, days };
    },
  );
  return { months, visible };
}

export function treeSelection(rows: TreeRow[], anchor?: number, workerId?: TreeRow["workerId"]) {
  if (anchor === undefined) return rows[0];
  if (workerId) {
    const match = rows.find((row) => row.entryId === anchor && row.workerId === workerId);
    if (match) return match;
  }
  return rows.find((row) => row.entryId <= anchor) ?? rows.at(-1);
}

export function pageQuery(
  query: TreeQuery,
  page: TreePage,
  direction: "older" | "newer",
): TreeQuery {
  const { mode, date, query: text } = query;
  return {
    mode,
    date,
    query: text,
    ...(direction === "older"
      ? { before: page.rows.at(-1)?.entryId }
      : { after: page.rows[0]?.entryId }),
  };
}
