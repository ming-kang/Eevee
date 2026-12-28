import {
  isHistoryMessage,
  MARK_REFERENCE_LIMIT,
  plainText,
  type TreePage,
  type TreeQuery,
  type TreeRow,
} from "@eevee/protocol";
import type { MessageFocus } from "./quote.ts";

export const HISTORY_PAGE_LIMIT = 40;

export type HistoryRequest = {
  mode?: TreeQuery["mode"];
  around?: number;
  toolCallId?: string;
  editEntryId?: number;
  search?: string;
};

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

export function historyContext(row: TreeRow, mode: TreeQuery["mode"], query: string) {
  const terms = query
    .toLowerCase()
    .split(/[\s"]+/)
    .filter(Boolean);
  const matches = (text: string) => terms.some((term) => text.toLowerCase().includes(term));
  return {
    quote: !!row.quote && (!row.preview || matches(row.quote)),
    marks: mode === "marked" || row.marks.some((mark) => matches(mark.text)),
  };
}

export function treePreview({ source, preview }: Pick<TreeRow, "source" | "preview">) {
  if (source === "tool" || source === "task") return preview;
  return plainText(preview) || preview;
}

export function treeRowKey(row: Pick<TreeRow, "entryId" | "source" | "workerId" | "questionId">) {
  return `${row.entryId}:${row.source}:${row.workerId ?? ""}:${row.questionId ?? ""}`;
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

export function treeDays(rows: readonly TreeRow[]) {
  const groups: { date: string; items: TreeRow[] }[] = [];
  for (const row of rows) {
    const date = treeDate(row.at);
    const last = groups.at(-1);
    if (last?.date === date) last.items.push(row);
    else groups.push({ date, items: [row] });
  }
  return groups;
}

export function treeSelection(
  rows: readonly TreeRow[],
  anchor?: number,
  workerId?: TreeRow["workerId"],
) {
  if (anchor === undefined) return rows[0];
  const match = rows.find(
    (row) => row.entryId === anchor && (!workerId || row.workerId === workerId),
  );
  return match ?? rows.find((row) => row.entryId <= anchor) ?? rows.at(-1);
}

export function moveTreeSelection<T>(
  rows: readonly T[],
  current: T | undefined,
  delta: number,
): T | undefined {
  if (!rows.length) return undefined;
  const index = current ? rows.indexOf(current) : -1;
  const next = index < 0 ? (delta > 0 ? 0 : rows.length - 1) : index + delta;
  return rows[Math.max(0, Math.min(rows.length - 1, next))];
}

export function pageQuery(
  query: TreeQuery,
  page: TreePage,
  direction: "older" | "newer",
): TreeQuery {
  const { mode, date, query: text } = query;
  const cursor = direction === "older" ? page.rows.at(-1)?.entryId : page.rows[0]?.entryId;
  return {
    mode,
    limit: HISTORY_PAGE_LIMIT,
    ...(date ? { date } : {}),
    ...(text ? { query: text } : {}),
    ...(cursor !== undefined
      ? direction === "older"
        ? { before: cursor }
        : { after: cursor }
      : {}),
  };
}

export function latestQuery(query: TreeQuery, search = query.query): TreeQuery {
  return {
    mode: query.mode,
    limit: HISTORY_PAGE_LIMIT,
    ...(query.date ? { date: query.date } : {}),
    ...(search ? { query: search } : {}),
  };
}

export function requestToQuery(request: HistoryRequest): TreeQuery {
  const locate =
    request.around !== undefined ||
    request.toolCallId !== undefined ||
    request.editEntryId !== undefined;
  const mode = request.mode ?? (locate ? "all" : "dialogue");
  const text = request.search?.trim() || undefined;
  const around = request.around ?? request.editEntryId;
  return {
    mode,
    limit: HISTORY_PAGE_LIMIT,
    ...(text ? { query: text } : {}),
    ...(around !== undefined ? { around } : {}),
  };
}

export function filterTreeQuery(
  current: TreeQuery,
  mode: TreeQuery["mode"],
  date: string | undefined,
  text?: string,
  anchorEntryId?: number,
): TreeQuery {
  const search = text?.trim() || undefined;
  const around = anchorEntryId ?? current.around;
  return {
    mode,
    limit: HISTORY_PAGE_LIMIT,
    ...(date ? { date } : {}),
    ...(search ? { query: search } : {}),
    ...(around !== undefined ? { around } : {}),
  };
}

export function findToolRow(rows: readonly TreeRow[], callId: string, entryId?: number) {
  return rows.find(
    (row) =>
      (entryId === undefined || row.entryId === entryId) &&
      (row.toolCallId === callId || row.tools?.some((tool) => tool.id === callId)),
  );
}

export type HistoryTurnGroup = {
  key: string;
  users: TreeRow[];
  replies: TreeRow[];
};

export function groupTurns(rows: readonly TreeRow[]): HistoryTurnGroup[] {
  const turns: HistoryTurnGroup[] = [];
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (!row) continue;
    const current = turns.at(-1);
    if (row.source === "user") {
      if (current && current.users.length > 0 && current.replies.length === 0) {
        current.users.push(row);
      } else {
        turns.push({ key: treeRowKey(row), users: [row], replies: [] });
      }
    } else if (row.source === "assistant") {
      if (current) current.replies.push(row);
      else turns.push({ key: `orphan:${treeRowKey(row)}`, users: [], replies: [row] });
    }
  }
  return turns.reverse();
}

export function keyedRows(rows: readonly TreeRow[]) {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const base = treeRowKey(row);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { row, key: count === 0 ? base : `${base}#${count}` };
  });
}

export function turnRows(turns: readonly HistoryTurnGroup[]): TreeRow[] {
  return turns.flatMap((turn) => [...turn.users, ...turn.replies]);
}

export function historyDayViews(rows: readonly TreeRow[], query: TreeQuery) {
  const browse = query.mode === "dialogue" && !query.query;
  return treeDays(rows).map(({ date, items }) => {
    if (!browse) return { date, flat: keyedRows(items), ordered: items };
    const turns = groupTurns(items);
    return { date, turns, ordered: turnRows(turns) };
  });
}

export function historyBodyText(row: TreeRow): string {
  if (row.source === "tool" && row.tools?.length) return "";
  return row.source === "user" ? row.preview : treePreview(row);
}

export function formatTreeDate(value: string, locale: string): string {
  if (value.length === 7)
    return new Date(`${value}-01T00:00:00`).toLocaleDateString(locale, {
      year: "numeric",
      month: "short",
    });
  if (value.length === 4)
    return new Date(`${value}-01-01T00:00:00`).toLocaleDateString(locale, { year: "numeric" });
  return new Date(`${value}T00:00:00`).toLocaleDateString(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}
