import {
  isHistoryMessage,
  MARK_REFERENCE_LIMIT,
  plainText,
  type TreePage,
  type TreeQuery,
  type TreeRow,
  type TreeToolSummary,
} from "@eevee/protocol";
import type { Problem } from "./error-messages.ts";
import type { MessageFocus } from "./quote.ts";

export const HISTORY_PAGE_LIMIT = 40;

export type HistoryRequest = {
  mode?: TreeQuery["mode"];
  around?: number;
  toolCallId?: string;
  summaryEntryId?: number;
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

export type MarkEdit = { draft: MarkDraft; busy: boolean; error?: Problem };

type MarkEdits = { active?: number; entries: ReadonlyMap<number, MarkEdit> };
type MarkChange =
  | { type: "open"; row: TreeRow }
  | { type: "resume"; entryId?: number }
  | { type: "change" | "saving" | "close"; draft: MarkDraft }
  | { type: "failed"; draft: MarkDraft; error: Problem };

export function markEdits(state: MarkEdits, change: MarkChange): MarkEdits {
  if (change.type === "resume")
    return {
      active:
        change.entryId !== undefined && state.entries.has(change.entryId)
          ? change.entryId
          : undefined,
      entries: state.entries,
    };
  const entries = new Map(state.entries);
  if (change.type === "open") {
    const active = change.row.entryId;
    if (!entries.has(active)) entries.set(active, { draft: editMark(change.row), busy: false });
    return { active, entries };
  }
  const { draft } = change;
  const id = draft.target.entryId;
  const current = entries.get(id);
  if (!current) return state;
  if (change.type === "change") {
    if (state.active !== id || current.busy) return state;
  } else if (current.draft !== draft) return state;
  if (change.type === "close") {
    entries.delete(id);
    return { active: state.active === id ? undefined : state.active, entries };
  }
  entries.set(id, {
    draft,
    busy: change.type === "saving",
    error: change.type === "failed" ? change.error : undefined,
  });
  return { active: state.active, entries };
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

export function historyContext(row: TreeRow, marked: boolean, query: string) {
  const terms = query
    .toLowerCase()
    .split(/[\s"]+/)
    .filter(Boolean);
  const matches = (text: string) => terms.some((term) => text.toLowerCase().includes(term));
  return {
    quote: !!row.quote && (!row.preview || matches(row.quote)),
    marks: marked || row.marks.some((mark) => matches(mark.text)),
  };
}

export function treePreview({ source, preview }: Pick<TreeRow, "source" | "preview">) {
  if (source === "tool" || source === "task") return preview;
  return plainText(preview) || preview;
}

export function treeRowKey(row: Pick<TreeRow, "entryId" | "source" | "workerId" | "questionId">) {
  return `${row.entryId}:${row.source}:${row.workerId ?? ""}:${row.questionId ?? ""}`;
}

export function treeFocus(row: TreeRow, conversationId: number, tool?: TreeToolSummary) {
  if (row.source === "dispatch") {
    if (!row.ticketId) return;
    return { kind: "ticket" as const, ticketId: row.ticketId, workerId: row.workerId };
  }
  let key = `${row.entryId}:0`;
  const callId = tool?.id ?? row.toolCallId;
  if (callId) {
    const call = tool ?? row.tools?.find((item) => item.id === callId);
    if (call?.recordOnly) return;
    key = `tool:${key}:${callId}`;
  }
  if (row.questionId) key = `question:${row.questionId}`;
  return { kind: "message", key, conversationId } satisfies MessageFocus;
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
  const cursor = direction === "older" ? page.rows.at(-1)?.entryId : page.rows[0]?.entryId;
  return {
    ...latestQuery(query),
    ...(cursor !== undefined
      ? direction === "older"
        ? { before: cursor }
        : { after: cursor }
      : {}),
  };
}

export type HistoryFilters = Pick<TreeQuery, "mode" | "date" | "query" | "marked" | "source">;

export function requiresFullRecord(source: TreeQuery["source"]) {
  return source === "worker" || source === "tool" || source === "compaction";
}

export function searchQuery(filters: HistoryFilters): TreeQuery {
  const { source, date, marked } = filters;
  const query = filters.query?.trim();
  const mode = requiresFullRecord(source) ? "all" : (filters.mode ?? (query ? "all" : "dialogue"));
  return {
    mode,
    limit: HISTORY_PAGE_LIMIT,
    ...(source && { source }),
    ...(marked && { marked }),
    ...(date && { date }),
    ...(query && { query }),
  };
}

export function latestQuery(query: TreeQuery, search = query.query): TreeQuery {
  return searchQuery({ ...query, query: search });
}

export function requestToQuery(request: HistoryRequest): TreeQuery {
  const around = request.around ?? request.summaryEntryId ?? request.editEntryId;
  const detail = request.toolCallId !== undefined || request.summaryEntryId !== undefined;
  return {
    ...searchQuery({
      mode: detail ? "all" : (request.mode ?? (around !== undefined ? "all" : undefined)),
      query: request.search,
    }),
    ...(around !== undefined && { around }),
  };
}

export type HistoryState = {
  filters: HistoryFilters;
  results: TreeQuery;
  record?: { query: TreeQuery; target: HistoryRequest; fromResults: boolean };
};

export function supplementQuery(
  { filters, results, record }: HistoryState,
  page: TreePage | undefined,
  input: string,
) {
  if (!page || page.rows.length || record || !results.query || results.query !== input.trim())
    return;
  if (filters.mode || filters.date || filters.source || filters.marked) return;
  if (results.before || results.after || results.around) return;
  return results.query;
}

export function searchHistory(filters: HistoryFilters): HistoryState {
  return { filters, results: searchQuery(filters) };
}

export function historyRequest(current: HistoryState, request: HistoryRequest): HistoryState {
  const { filters, results } = current;
  const query = requestToQuery(request);
  if (
    query.around !== undefined ||
    request.toolCallId !== undefined ||
    (request.mode === "all" && !query.query)
  ) {
    return { filters, results, record: { query, target: request, fromResults: false } };
  }
  if (query.query) return searchHistory({ query: query.query, mode: request.mode });
  return { filters, results };
}

export function openContext(current: HistoryState, target: HistoryRequest): HistoryState {
  return {
    ...current,
    record: { target, query: requestToQuery({ ...target, mode: "all" }), fromResults: true },
  };
}

export function historyTarget(rows: readonly TreeRow[], request: HistoryRequest) {
  if (request.toolCallId !== undefined)
    return findToolRow(rows, request.toolCallId, request.around);
  if (request.summaryEntryId !== undefined)
    return rows.find(
      (row) => row.entryId === request.summaryEntryId && row.source === "compaction",
    );
  const id = request.editEntryId ?? request.around;
  return rows.find(
    (row) => row.entryId === id && (request.editEntryId === undefined || isHistoryMessage(row)),
  );
}

export function toolsForRow(row: TreeRow) {
  if (row.tools?.length) return row.tools;
  if (row.source === "tool" && row.toolCallId)
    return [{ id: row.toolCallId, name: "", preview: row.preview }];
  return [];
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

export function historyDayViews(rows: readonly TreeRow[], query: TreeQuery, viewingRecord = false) {
  const browse =
    !viewingRecord && query.mode === "dialogue" && !query.query && !query.marked && !query.source;
  const ordered = viewingRecord ? rows.toSorted((a, b) => a.entryId - b.entryId) : rows;
  return treeDays(ordered).map(({ date, items }) => {
    if (!browse) return { date, flat: keyedRows(items), ordered: items };
    const turns = groupTurns(items);
    return { date, turns, ordered: turnRows(turns) };
  });
}

export function historyBodyText(row: TreeRow): string {
  if (row.source === "tool" && toolsForRow(row).length) return "";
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
