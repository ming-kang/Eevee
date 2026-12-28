import { utf8HeadClip } from "@eevee/agent";
import { estimateTokens, ticketTitle } from "@eevee/protocol";

export const TICKET_BRIEF_MAX_TOKENS = 4096;
const LEAD_MAX_TOKENS = 1000;
const LEAD_MAX_LINES = 40;
const LEAD_LINE_MAX_BYTES = 1800;
const OUTLINE_MAX_TOKENS = 1000;
const OUTLINE_MAX_HEADINGS = 120;
const OUTLINE_LABEL_BYTES = 480;

const escapeAttribute = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

export function formatTicketBriefText(ticket: {
  readonly id: string;
  readonly content: string;
  readonly revision?: number;
}): string {
  const title = escapeAttribute(ticketTitle(ticket.content) || "Ticket");
  const full = `<ticket id="${ticket.id}" title="${title}">\n${ticket.content.trim()}\n</ticket>`;
  if (estimateTokens(full) <= TICKET_BRIEF_MAX_TOKENS) return full;

  const lines = ticket.content.split("\n");
  const totalLines = lines.length;
  const leadLines: string[] = [];
  let leadTokens = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (Buffer.byteLength(line, "utf8") > LEAD_LINE_MAX_BYTES || leadLines.length >= LEAD_MAX_LINES)
      break;
    const cost = estimateTokens(line) + 2;
    if (leadLines.length > 0 && leadTokens + cost > LEAD_MAX_TOKENS) break;
    leadLines.push(line);
    leadTokens += cost;
  }
  const completeLeadLines = leadLines.length;

  const outlineLines: string[] = [];
  let outlineTokens = 0;
  let omittedHeadings = 0;
  let fence: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]?.slice(0, 1);
      if (fence === undefined) fence = marker;
      else if (marker === fence) fence = undefined;
      continue;
    }
    if (fence !== undefined || !/^#{1,6}[ \t]+\S/.test(line)) continue;
    const flat = line.replace(/\s+/g, " ").trim();
    const clipped = utf8HeadClip(flat, OUTLINE_LABEL_BYTES);
    const label = clipped.length < flat.length ? `${clipped}…` : clipped;
    const row = `L${i + 1} ${label}`;
    const cost = estimateTokens(row) + 2;
    if (
      outlineLines.length >= OUTLINE_MAX_HEADINGS ||
      (outlineLines.length > 0 && outlineTokens + cost > OUTLINE_MAX_TOKENS)
    ) {
      omittedHeadings++;
      continue;
    }
    outlineLines.push(row);
    outlineTokens += cost;
  }
  if (omittedHeadings > 0)
    outlineLines.push(
      `… ${omittedHeadings} more headings omitted; jump to them with read offset=<line>.`,
    );

  const basePath = `eevee:${ticket.id}`;
  const nextOffset = Math.min(completeLeadLines + 1, totalLines);
  const nextHref =
    ticket.revision === undefined
      ? `${basePath}?offset=${nextOffset}`
      : `${basePath}?revision=${ticket.revision}&offset=${nextOffset}`;
  const leadLabel =
    completeLeadLines > 0
      ? `complete lines 1-${completeLeadLines} of ${totalLines}`
      : `none yet (line 1 is long or large; 0 complete lines shown of ${totalLines})`;
  const omittedRange =
    completeLeadLines < totalLines
      ? `Lines ${nextOffset}-${totalLines} of ${totalLines} are omitted from this brief`
      : `Only part of the brief is shown above for line ${nextOffset}`;
  const revisionNote =
    ticket.revision === undefined ? "" : ` Content revision: ${ticket.revision}.`;

  const body = [
    `Lead (${leadLabel}):`,
    leadLines.length ? leadLines.join("\n") : "(no complete lead lines included)",
    "",
    `${omittedRange}. Outline line numbers refer to the content in this brief.${revisionNote}`,
    "",
    "Outline:",
    outlineLines.length ? outlineLines.join("\n") : "(no Markdown headings)",
    "",
    `Re-read from the first incomplete line (line ${nextOffset}, starting from its character 0, never skipping its omitted tail) with read({ path: "${nextHref}" }). If read reports a Ticket revision change, discard partial pages and re-read from read({ path: "${basePath}" }) instead of mixing versions.`,
  ].join("\n");
  return `<ticket id="${ticket.id}" title="${title}">\n${body}\n</ticket>`;
}
