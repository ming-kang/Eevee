import {
  isHistoryMessage,
  isTreeSearch,
  plainText,
  type TreePage,
  type TreeQuery,
  TreeQuerySchema,
  type TreeRow,
  type TreeToolSummary,
  validateWithSchema,
} from "@eevee/protocol";
import type { ProjectRoute } from "../../route.ts";

export const sources = ["user", "assistant", "worker", "tool", "compaction"] as const;
export type Mode = NonNullable<TreeQuery["mode"]>;
export type Direction = "older" | "newer";
export type Filters = Pick<TreeQuery, "source" | "marked" | "query" | "date"> & { mode: Mode };

export function needsAll(source: TreeQuery["source"]) {
  return source === "worker" || source === "tool" || source === "compaction";
}

export function filtersFor(
  route: Pick<ProjectRoute, "source" | "marked" | "mode" | "date" | "q">,
): Filters {
  const source = sources.find((source) => route.source === source);
  const query = route.q?.trim().slice(0, 256) || undefined;
  const mode =
    route.mode === "all" || needsAll(source) || (route.mode !== "dialogue" && query)
      ? "all"
      : "dialogue";
  return {
    mode,
    source,
    marked: route.marked === "1" || undefined,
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

type ReadTree = (query: TreeQuery) => Promise<TreePage>;

export async function listHistory(read: ReadTree, query: TreeQuery): Promise<TreePage> {
  if (query.mode !== "dialogue" || isTreeSearch(query) || query.around || query.after)
    return read(query);
  // Unfiltered dialogue includes tools. Page the two message sources together so long runs cannot hide entire pages.
  const [user, assistant] = await Promise.all([
    read({ ...query, source: "user" }),
    read({ ...query, source: "assistant" }),
  ]);
  const ordered = [...user.rows, ...assistant.rows]
    .filter(isHistoryMessage)
    .sort((a, b) => b.entryId - a.entryId);
  const rows = ordered.slice(0, query.limit ?? 50);
  return {
    conversationId: user.conversationId,
    rows,
    older: user.older || assistant.older || rows.length < ordered.length,
    newer: user.newer || assistant.newer,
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

export function resultPairs(rows: readonly TreeRow[], pair: boolean) {
  const results: { row: TreeRow; prompt?: TreeRow; key: string }[] = [];
  const seen = new Map<string, number>();
  for (const row of rows) {
    const last = results.at(-1);
    if (pair && !last?.prompt && last?.row.source === "assistant" && row.source === "user") {
      last.prompt = row;
      continue;
    }
    const key = rowKey(row);
    const ordinal = seen.get(key) ?? 0;
    seen.set(key, ordinal + 1);
    results.push({ row, key: `${key}:${ordinal}` });
  }
  return results;
}

type Call = { row: TreeRow; tool: TreeToolSummary };
type ContextItem =
  { key: string; row: TreeRow; calls?: undefined } | { key: string; calls: Call[] };

export function contextItems(rows: readonly TreeRow[]) {
  const items: ContextItem[] = [];
  for (const { key, row } of resultPairs(rows, false)) {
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
  const text = candidate.replace(/\s+/g, " ").trim();
  const hit = matches(text, terms)[0];
  if (text.length <= length) return text;
  let start = Math.max(0, (hit?.start ?? 0) - Math.round(length / 4));
  let end = Math.max(start + length, hit?.end ?? 0);
  if (start && /[\uDC00-\uDFFF]/.test(text.charAt(start))) start--;
  if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end++;
  return `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}
