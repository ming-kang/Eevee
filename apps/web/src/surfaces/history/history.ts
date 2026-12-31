import {
  isHistoryMessage,
  plainText,
  type TreePage,
  type TreeQuery,
  TreeQuerySchema,
  type TreeRow,
  type TreeToolSummary,
  validateWithSchema,
} from "@eevee/protocol";
import type { ProjectRoute } from "../../route.ts";

export const sources = ["user", "assistant", "tool"] as const;
export type Mode = NonNullable<TreeQuery["mode"]>;
export type Direction = "older" | "newer";
export type Filters = Pick<TreeQuery, "source" | "marked" | "query" | "date"> & { mode: Mode };

export function filtersFor(
  route: Pick<ProjectRoute, "source" | "marked" | "mode" | "date" | "q">,
): Filters {
  const source = sources.find((source) => route.source === source);
  const query = route.q?.trim().slice(0, 256) || undefined;
  const mode = source === "tool" ? "all" : route.mode === "images" ? "images" : "messages";
  return {
    mode,
    source,
    marked: (source !== "tool" && route.marked === "1") || undefined,
    query,
    date:
      route.date && validateWithSchema(TreeQuerySchema, { date: route.date }).ok
        ? route.date
        : undefined,
  };
}

export function cursorFor(query: TreeQuery, page: TreePage, direction: Direction): TreeQuery {
  const { around: _around, before: _before, after: _after, ...filters } = query;
  const cursor = direction === "older" ? page.rows.at(-1)?.entryId : page.rows[0]?.entryId;
  return { ...filters, ...(direction === "older" ? { before: cursor } : { after: cursor }) };
}

export function joinPage(current: TreePage, next: TreePage, direction: Direction): TreePage {
  const loaded = new Set(current.rows.map((row) => row.entryId));
  const unique = next.rows.filter((row) => !loaded.has(row.entryId));
  return {
    ...current,
    [direction]: next[direction] && unique.length > 0,
    rows: direction === "older" ? [...current.rows, ...unique] : [...unique, ...current.rows],
  };
}

export function localDay(at: number) {
  const date = new Date(at);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((n) => String(n).padStart(2, "0"))
    .join("-");
}

export function dayGroups(rows: readonly TreeRow[]) {
  const days: { day: string; rows: TreeRow[] }[] = [];
  for (const row of rows) {
    const day = localDay(row.at);
    const last = days.at(-1);
    if (last && last.day === day) last.rows.push(row);
    else days.push({ day, rows: [row] });
  }
  return days;
}

export function rowKey(row: TreeRow) {
  return [row.entryId, row.source, row.workerId, row.questionId, row.ticketId, row.toolCallId].join(
    ":",
  );
}

export function resultDays(rows: readonly TreeRow[]) {
  return dayGroups(rows).map(({ day, rows }) => {
    const groups = Map.groupBy(rows, (row) =>
      isHistoryMessage(row) ? (row.turnEntryId ?? row) : row,
    );
    const turns = Array.from(groups.values(), (turn) => turn.toReversed());
    return { day, turns };
  });
}

export function orderedResults(page: TreePage) {
  return resultDays(page.rows).flatMap(({ turns }) => turns.flat());
}

export type Step = -1 | 1;
export function destination(
  page: TreePage,
  current: TreeRow,
  delta: Step,
): TreeRow | Direction | undefined {
  const rows = orderedResults(page);
  const index = rows.findIndex((row) => rowKey(row) === rowKey(current));
  if (index < 0) return;
  const candidate = rows[index + delta];
  const oldest = page.rows.at(-1);
  const newest = page.rows[0];
  // Pages descend by entry, but replies inside each turn ascend. Resolve split turns before crossing their edges.
  if (
    page.older &&
    oldest?.turnEntryId &&
    oldest.entryId !== oldest.turnEntryId &&
    ((delta === 1 && candidate === oldest) || (delta === -1 && rows[index] === oldest))
  )
    return "older";
  if (
    page.newer &&
    newest?.turnEntryId &&
    ((delta === -1 && candidate === newest) || (delta === 1 && rows[index] === newest))
  )
    return "newer";
  if (candidate) return candidate;
  const direction = delta === 1 ? "older" : "newer";
  return page[direction] ? direction : undefined;
}

export function hitCount(page: TreePage) {
  return String(page.rows.length) + (page.older || page.newer ? "+" : "");
}

type Call = { row: TreeRow; tool: TreeToolSummary };
type ContextItem =
  { key: string; row: TreeRow; calls?: undefined } | { key: string; calls: Call[] };

export function contextItems(rows: readonly TreeRow[]) {
  const items: ContextItem[] = [];
  const seen = new Map<string, number>();
  for (const row of rows) {
    const id = rowKey(row);
    const ordinal = seen.get(id) ?? 0;
    seen.set(id, ordinal + 1);
    const key = `${id}:${ordinal}`;
    const tools = row.tools?.length
      ? row.tools
      : row.source === "tool" && row.toolCallId
        ? [{ id: row.toolCallId, name: "", preview: row.preview }]
        : [];
    if (row.source !== "tool" || !tools.length) items.push({ key, row });
    if (!tools.length) continue;
    const calls = tools.map((tool) => ({ row, tool }));
    const previous = items.at(-1);
    if (previous?.calls) previous.calls.push(...calls);
    else items.push({ key: `tools:${key}`, calls });
  }
  return items;
}

export function termsOf(query = "") {
  const words = query.toLowerCase().matchAll(/"([^"]*[^"\s][^"]*)"|\S+/g);
  return [...new Set(Array.from(words, ([word, phrase]) => phrase ?? word))].sort(
    (a, b) => b.length - a.length,
  );
}

export function matches(text: string, terms: readonly string[]) {
  if (!terms.length) return [];
  const pattern = terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return Array.from(text.matchAll(new RegExp(pattern, "giu")), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

export function snippet(row: TreeRow, terms: readonly string[], length = 125) {
  const preview = row.source === "tool" ? row.preview : plainText(row.preview) || row.preview;
  const choices = [preview, row.quote, ...row.marks.map((mark) => mark.text)].filter(
    (text): text is string => Boolean(text),
  );
  const candidate = choices.find((text) => matches(text, terms).length) ?? choices[0] ?? "";
  return excerpt(candidate, terms, length);
}

export function markPreview(text: string, terms: readonly string[]) {
  return excerpt(text, terms, 140, 12);
}

export function previewParts(row: TreeRow, terms: readonly string[]) {
  const plain = plainText(row.preview);
  const useRaw =
    row.source !== "assistant" ||
    !plain ||
    (matches(row.preview, terms).length > 0 && !matches(plain, terms).length);
  const body = useRaw ? row.preview : plain;
  const first = row.preview.split(/\n\s*\n/)[0] ?? "";
  const paragraph = useRaw ? first : plainText(first);
  const brief =
    first.length < row.preview.length && paragraph.length >= 30 ? `${paragraph}…` : body;
  const relevant = (s: string) => !!s && (!terms.length || !!matches(s, terms).length);
  const trim = (s: string) => excerpt(s, terms, 140, 14);
  return {
    body: terms.length ? trim(body) : brief,
    quote: row.quote && relevant(row.quote) ? trim(row.quote) : undefined,
  };
}

function excerpt(
  candidate: string,
  terms: readonly string[],
  length: number,
  lead = Math.round(length / 4),
) {
  const text = candidate.replace(/\s+/g, " ").trim();
  const hit = matches(text, terms)[0];
  if (text.length <= length && (!hit || hit.start < lead * 2)) return text;
  let start = Math.max(0, (hit?.start ?? 0) - lead);
  let end = Math.max(start + length, hit?.end ?? 0);
  if (start && /[\uDC00-\uDFFF]/.test(text.charAt(start))) start--;
  if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end++;
  return `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}
