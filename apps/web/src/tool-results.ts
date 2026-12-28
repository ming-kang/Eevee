import {
  GrepToolDetailsSchema,
  HistoryCalendarSchema,
  type HistoryResultRow,
  HistoryToolDetailsSchema,
  TicketListDetailsSchema,
  validateWithSchema,
} from "@eevee/protocol";
import type { EeveeRef } from "./eevee-links.ts";
import { type Locale, type LocaleKey, translate } from "./i18n-core.ts";
import { questionKey } from "./question-transcript.ts";
import { formatMessageTime, type ToolStep } from "./transcript.ts";
import { asRecord } from "./transcript-tools.ts";
import { BREAK } from "./visible-text.ts";

type LocalTarget = { kind: "local"; key: string };
type MatchTarget = { kind: "match"; path: string; line: number };
export type ResultRow = {
  id: string;
  lead: string;
  author?: string;
  text: string;
  quote?: string;
  mark?: string;
  note?: string;
  target?: LocalTarget | MatchTarget | EeveeRef;
};
export type ToolResults = { rows: ResultRow[]; empty: LocaleKey; query?: string };

export function resultText(results: ToolResults, locale: Locale) {
  if (!results.rows.length) return translate(locale, results.empty);
  return results.rows
    .flatMap(({ lead, author, text, quote, mark, note }) =>
      [lead, author, text, quote, mark, note].filter(Boolean),
    )
    .join(BREAK);
}

function historyTarget(row: HistoryResultRow): ResultRow["target"] {
  const { source, entryId, workerId, questionId, answerEntryId } = row;
  switch (source) {
    case "user":
    case "assistant":
    case "router":
    case "worker":
      return { kind: "local", key: `${entryId}:0` };
    case "question":
      return questionId && { kind: "local", key: questionKey(questionId) };
    case "reply":
      if (workerId && answerEntryId) return { kind: "message", workerId, entryId: answerEntryId };
      return undefined;
    case "dispatch":
      return workerId && { kind: "worker", workerId };
    case "tool":
      return undefined;
  }
}

const authors = {
  user: "User",
  assistant: "Router",
  router: "Router",
  question: "Reply",
  dispatch: "Dispatch",
  worker: "Worker",
  reply: "Worker",
  tool: "Tool",
} satisfies Record<HistoryResultRow["source"], LocaleKey>;

function historyRow(
  row: HistoryResultRow,
  locale: Locale,
  source: unknown,
  index: number,
): ResultRow {
  const { entryId, at, workerId, preview, imageCount, quote, mark } = row;
  const by = source === row.source ? undefined : translate(locale, authors[row.source]);
  return {
    id: `${entryId}:${row.source}:${workerId ?? ""}:${index}`,
    lead: formatMessageTime(at),
    author: [by, workerId].filter(Boolean).join(" "),
    text: preview,
    quote: quote && `${translate(locale, "Quoted text")} · ${quote}`,
    mark: mark && `${translate(locale, "Mark note")} · ${mark}`,
    note: imageCount ? translate(locale, "{count} images", { count: imageCount }) : undefined,
    target: historyTarget(row),
  };
}

export function toolResults(
  { name, status, args, details }: ToolStep,
  locale: Locale,
): ToolResults | undefined {
  if (status !== "done" || !details) return;
  const query = typeof args?.query === "string" ? args.query : undefined;
  if (name === "history") {
    if (asRecord(details).kind === "calendar") {
      const calendar = validateWithSchema(HistoryCalendarSchema, details);
      if (!calendar.ok) return;
      return {
        rows: calendar.value.periods.map(({ date, total, preview }) => ({
          id: date,
          lead: date,
          text: preview,
          note: translate(locale, "{count} exchanges", { count: total }),
        })),
        empty: "No matching history.",
      };
    }
    const history = validateWithSchema(HistoryToolDetailsSchema, details);
    if (!history.ok) return;
    return {
      rows: history.value.rows.map((row, index) => historyRow(row, locale, args?.source, index)),
      query: args?.action === "search" ? query : undefined,
      empty: "No results on this page",
    };
  }
  if (name === "ticket" && args?.action === "list") {
    const list = validateWithSchema(TicketListDetailsSchema, details);
    if (!list.ok) return;
    return {
      rows: list.value.tickets.map(({ ticketId, title, closed }) => ({
        id: ticketId,
        lead: ticketId,
        text: title || translate(locale, "Untitled"),
        note: closed ? translate(locale, "Closed") : undefined,
        target: { kind: "ticket", ticketId, selection: { id: ticketId } },
      })),
      query,
      empty: query ? "No matching tickets." : "No tickets yet",
    };
  }
  if (name === "grep") {
    const matches = validateWithSchema(GrepToolDetailsSchema, details);
    if (!matches.ok) return;
    const dir =
      typeof args?.path === "string" && args.path !== "." ? args.path.replace(/[\\/]+$/, "") : "";
    return {
      rows: matches.value.matches
        .filter((hit) => !hit.context)
        .map(({ file, line, text }) => {
          const path = dir && !/^(?:[a-z]:)?[\\/]/i.test(file) ? `${dir}/${file}` : file;
          const lead = `${file}:${line}`;
          return { id: lead, lead, text, target: { kind: "match", path, line } };
        }),
      empty: "No matches found",
    };
  }
}
