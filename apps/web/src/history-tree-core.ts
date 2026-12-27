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
  return `${row.entryId}:${row.workerId ?? row.source}:${row.questionId ?? ""}`;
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
  if (workerId) {
    const match = rows.find((row) => row.entryId === anchor && row.workerId === workerId);
    if (match) return match;
  }
  return rows.find((row) => row.entryId <= anchor) ?? rows.at(-1);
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

export function latestQuery(query: TreeQuery): TreeQuery {
  return {
    mode: query.mode,
    limit: HISTORY_PAGE_LIMIT,
    ...(query.date ? { date: query.date } : {}),
    ...(query.query ? { query: query.query } : {}),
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

export function findToolRow(rows: readonly TreeRow[], callId: string) {
  return rows.find(
    (row) => row.toolCallId === callId || row.tools?.some((tool) => tool.id === callId),
  );
}
