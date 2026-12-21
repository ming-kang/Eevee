import { searchPreview } from "./excerpt.ts";
import {
  eventDay,
  type RouterHistoryFilter,
  type RouterHistoryIndex,
  type RouterHistoryQuery,
} from "./records.ts";

function midnight(day: string): Date {
  const date = new Date(`${day}T00:00:00`);
  if (!Number.isFinite(date.getTime()) || eventDay(date.getTime()) !== day)
    throw new Error("Use a valid calendar date in YYYY-MM-DD format.");
  return date;
}

export function dateRange(from?: string, to?: string): RouterHistoryFilter {
  const start = from === undefined ? undefined : midnight(from).getTime();
  const until = to === undefined ? undefined : midnight(to).setHours(24, 0, 0, 0);
  if (start !== undefined && until !== undefined && start >= until)
    throw new Error("The first date must not be later than the last date.");
  return { from: start, until };
}

export function listExchanges(index: RouterHistoryIndex, query: RouterHistoryQuery): string {
  const rows = index.search({ ...query, limit: query.limit + 1 });
  const page = rows.slice(0, query.limit);
  const lines = page.map((event) => searchPreview(event, query.query));
  const last = page.at(-1);
  if (last && rows.length > page.length)
    lines.push(`[Continue with the same filters and cursor=${last.id}]`);
  return lines.join(query.query ? "\n\n" : "\n") || "No matching history.";
}

export function browseHistory(
  index: RouterHistoryIndex,
  date: string | undefined,
  query: RouterHistoryQuery,
): string {
  if (date !== undefined && !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(date))
    throw new Error("Browse by YYYY, YYYY-MM or YYYY-MM-DD, or omit date to list years.");
  if (date?.length === 10)
    return listExchanges(index, { ...query, ...dateRange(date, date), oldestFirst: true });

  const unit = date === undefined ? "year" : date.length === 4 ? "month" : "day";
  const filter: RouterHistoryFilter = { source: query.source, ticketId: query.ticketId };
  if (date) {
    const start = midnight(date.length === 4 ? `${date}-01-01` : `${date}-01`);
    filter.from = start.getTime();
    start.setMonth(start.getMonth() + (date.length === 4 ? 12 : 1));
    filter.until = start.setHours(0, 0, 0, 0);
  }
  const periods = index.calendar(unit, filter);
  if (!periods.length) return "No matching history.";
  const lines = periods.map(({ date, total, users, reports, firstUser }) => {
    const sample = firstUser ? ` | ${firstUser.replace(/\s+/g, " ").trim()}` : "";
    return `${date}  ${total} events (${users} user, ${reports} reports)${sample}`;
  });
  return ["Browse a date below for details. Counts and first user excerpts:", ...lines].join("\n");
}
