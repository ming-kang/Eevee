import type { TicketReportMeta } from "./transcript.ts";

export type TicketReport = {
  ticketId: string;
  status: string;
  title?: string;
  body: string;
  edited: string[];
  moreEdited: number;
};

const REPORT_SEPARATOR = "\n\n---\n\n";
const HEADING_LINE = /^Ticket (\S+) \[([\w-]+)\](?: (.*))?:$/;
const HEADING_INLINE = /^Ticket (\S+) \[([\w-]+)\](?: (.*?))?: /;
const EDITED_PREFIX = "Edited (edit/write): ";
const MORE_EDITED = /\s*\(\+(\d+) more\)$/;
const TRUNCATED = "[Truncated; read the Ticket for the full report.]";

function parseOne(part: string): TicketReport | undefined {
  const firstBreak = part.indexOf("\n");
  const firstLine = firstBreak === -1 ? part : part.slice(0, firstBreak);
  const lineMatch = HEADING_LINE.exec(firstLine);
  const match = lineMatch ?? HEADING_INLINE.exec(firstLine);
  if (!match) return undefined;
  const [heading, ticketId = "", status = "", title] = match;
  let body = lineMatch ? part.slice(firstLine.length) : part.slice(heading.length);
  let edited: string[] = [];
  let moreEdited = 0;
  const editedAt = body.lastIndexOf(`\n\n${EDITED_PREFIX}`);
  if (editedAt !== -1) {
    let list = body.slice(editedAt + 2 + EDITED_PREFIX.length).trim();
    const more = MORE_EDITED.exec(list);
    if (more) {
      moreEdited = Number(more[1]);
      list = list.slice(0, more.index);
    }
    edited = list ? list.split(", ") : [];
    body = body.slice(0, editedAt);
  }
  body = body.replace(TRUNCATED, "").trim();
  return { ticketId, status, ...(title ? { title } : {}), body, edited, moreEdited };
}

function reportChunks(text: string): string[] {
  const chunks: string[] = [];
  for (const part of text.split(REPORT_SEPARATOR)) {
    if (HEADING_INLINE.test(part) || HEADING_LINE.test(part.split("\n", 1)[0] ?? ""))
      chunks.push(part);
    else if (chunks.length > 0) chunks[chunks.length - 1] += REPORT_SEPARATOR + part;
    else return [];
  }
  return chunks;
}

function described(report: TicketReport, chunk: string, meta?: TicketReportMeta): TicketReport {
  if (!meta) return report;
  const status = meta.status ?? report.status;
  const heading = `Ticket ${meta.ticketId} [${status}]${meta.title ? ` ${meta.title}` : ""}:`;
  const body = chunk.startsWith(heading)
    ? (parseOne(`Ticket ${meta.ticketId} [${status}]:${chunk.slice(heading.length)}`)?.body ??
      report.body)
    : report.body;
  return {
    ...report,
    status,
    ...(meta.title ? { title: meta.title } : {}),
    body,
    ...(meta.editedPaths ? { edited: meta.editedPaths, moreEdited: 0 } : {}),
  };
}

export function ticketReports(
  text: string,
  meta: readonly TicketReportMeta[] = [],
): TicketReport[] {
  const chunks = reportChunks(text);
  return chunks.flatMap((chunk) => {
    const report = parseOne(chunk);
    if (!report) return [];
    return [
      described(
        report,
        chunk,
        meta.find((item) => item.ticketId === report.ticketId),
      ),
    ];
  });
}
