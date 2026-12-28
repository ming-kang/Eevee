import type { HistoryCalendar, HistoryToolDetails } from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { centeredExcerpt, historyResultRow, searchPreview, userTextForPreview } from "./excerpt.ts";
import {
  eventDay,
  type RouterHistoryFilter,
  type RouterHistoryIndex,
  type RouterHistoryQuery,
} from "./records.ts";
import { searchTerms } from "./text.ts";

function midnight(day: string): Date {
  const date = new Date(`${day}T00:00:00`);
  if (!Number.isFinite(date.getTime()) || eventDay(date.getTime()) !== day)
    throw new ProjectError("invalid_request", "Use a valid calendar date in YYYY-MM-DD format.");
  return date;
}

export function dateRange(from?: string, to?: string): RouterHistoryFilter {
  const start = from === undefined ? undefined : midnight(from).getTime();
  const until = to === undefined ? undefined : midnight(to).setHours(24, 0, 0, 0);
  if (start !== undefined && until !== undefined && start >= until)
    throw new Error("The first date must not be later than the last date.");
  return { from: start, until };
}

export function periodRange(date?: string): RouterHistoryFilter {
  if (!date) return {};
  if (date.length === 10) return dateRange(date, date);
  const start = midnight(date.length === 4 ? `${date}-01-01` : `${date}-01`);
  const from = start.getTime();
  start.setMonth(start.getMonth() + (date.length === 4 ? 12 : 1));
  return { from, until: start.setHours(0, 0, 0, 0) };
}

export function listExchanges(index: RouterHistoryIndex, query: RouterHistoryQuery) {
  const rows = index.search({ ...query, limit: query.limit + 1 });
  const lines: string[] = [];
  let length = 0;
  for (const event of rows.slice(0, query.limit)) {
    const preview = searchPreview(event, query.query);
    if (length + preview.length > 16_000 && lines.length) break;
    lines.push(preview);
    length += preview.length;
  }
  const details: HistoryToolDetails = {
    kind: "history",
    rows: rows.slice(0, lines.length).map((event) => historyResultRow(event, query.query)),
  };
  const last = rows[lines.length - 1];
  if (last && rows.length > lines.length)
    lines.push(`[Continue with the same filters and cursor=${last.id}]`);
  if (!lines.length) {
    const miss =
      searchTerms(query.query).length > 1
        ? "No exchange contains all of these words."
        : "No matching history.";
    const hints = [
      ...(query.query ? ["try fewer or other words"] : []),
      "browse by date",
      ...(query.marked ? ["omit marked to include unmarked messages"] : []),
    ];
    lines.push(`${miss} You can ${hints.join(", or ")}.`);
  }
  return { text: lines.join(query.query ? "\n\n" : "\n"), details };
}

export function browseHistory(
  index: RouterHistoryIndex,
  date: string | undefined,
  query: RouterHistoryQuery,
) {
  if (date !== undefined && !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(date))
    throw new Error("Browse by YYYY, YYYY-MM or YYYY-MM-DD, or omit date to list years.");
  if (date?.length === 10)
    return listExchanges(index, { ...query, ...dateRange(date, date), oldestFirst: true });

  const unit = date === undefined ? "year" : date.length === 4 ? "month" : "day";
  const filter: RouterHistoryFilter = {
    source: query.source,
    ticketId: query.ticketId,
    marked: query.marked,
    ...periodRange(date),
  };
  const periods = index.calendar(unit, filter);
  const details: HistoryCalendar = {
    kind: "calendar",
    periods: periods.slice(0, 100).map(({ date, total, firstUser }) => ({
      date,
      total,
      preview: firstUser ? centeredExcerpt(userTextForPreview(firstUser).body, undefined, 120) : "",
    })),
    ...(periods.length > 100 && { truncated: true }),
  };
  if (!periods.length)
    return {
      text: "No matching history in this range. Browse a wider date range or search by keyword.",
      details,
    };
  const lines = periods.map(({ date, total, users, replies, firstUser }) => {
    const sample = firstUser ? ` | ${firstUser.replace(/\s+/g, " ").trim()}` : "";
    return `${date}  ${total} events (${users} user, ${replies} replies)${sample}`;
  });
  return {
    text: ["Browse a date below for details. Counts and first user excerpts:", ...lines].join("\n"),
    details,
  };
}
