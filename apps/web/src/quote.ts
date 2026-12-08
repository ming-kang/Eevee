export function markdownQuote(text: string) {
  const content = text.trim();
  if (!content) return "";
  return content
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

export function appendQuote(draft: string, text: string) {
  const quote = markdownQuote(text);
  if (!quote) return draft;
  const gap = draft.endsWith("\n\n") ? "" : draft.endsWith("\n") ? "\n" : "\n\n";
  return `${draft}${draft ? gap : ""}${quote}\n\n`;
}

export function splitLeadingQuote(text: string): { quote?: string; body: string } {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  let index = 0;
  while (index < lines.length && lines[index]?.startsWith(">")) index++;
  if (index === 0) return { body: text };
  const quote = lines
    .slice(0, index)
    .map((line) => line.replace(/^>\s?/, ""))
    .join("\n")
    .trim();
  const body = lines.slice(index).join("\n").replace(/^\n+/, "");
  if (!quote || !body.trim()) return { body: text };
  return { quote, body };
}

export type QuoteAnchor =
  | { kind: "file"; path: string; start?: number; end?: number }
  | { kind: "note"; id: string; title?: string };

export function quoteAnchorLabel(anchor: QuoteAnchor) {
  if (anchor.kind === "note")
    return `@note-${anchor.id.replace(/^note-/, "")}${anchor.title ? ` · ${anchor.title}` : ""}`;
  if (anchor.start === undefined) return anchor.path;
  const end = anchor.end !== undefined && anchor.end > anchor.start ? `-${anchor.end}` : "";
  return `${anchor.path}:${anchor.start}${end}`;
}

export function anchoredQuote(anchor: QuoteAnchor, text: string) {
  const excerpt = text.replace(/\r\n?/g, "\n").trim();
  const label = quoteAnchorLabel(anchor)
    .replace(/[`\r\n]+/g, " ")
    .trim();
  return excerpt ? `\`${label}\`\n${excerpt}` : `\`${label}\``;
}

const ANCHOR_LINE = /^`([^`\n]+)`$/;
const NOTE_ANCHOR = /^@note-(\S+?)(?:\s+·\s+(.*))?$/;
const FILE_ANCHOR = /^(\S(?:.*\S)?)(?::(\d+)(?:-(\d+))?)$/;
const FILE_LIKE = /[\\/]|\.[\p{L}\p{N}]+$/u;

export function parseQuoteAnchor(quote: string): { anchor?: QuoteAnchor; excerpt: string } {
  const normalized = quote.replace(/\r\n?/g, "\n");
  const newline = normalized.indexOf("\n");
  const first = (newline < 0 ? normalized : normalized.slice(0, newline)).trim();
  const excerpt = newline < 0 ? "" : normalized.slice(newline + 1).trim();
  const label = ANCHOR_LINE.exec(first)?.[1]?.trim();
  if (!label) return { excerpt: quote };
  const note = NOTE_ANCHOR.exec(label);
  if (note?.[1]) {
    const title = note[2]?.trim();
    return { anchor: { kind: "note", id: note[1], ...(title ? { title } : {}) }, excerpt };
  }
  const ranged = FILE_ANCHOR.exec(label);
  if (ranged?.[1] && ranged[2]) {
    const start = Number(ranged[2]);
    const end = ranged[3] === undefined ? undefined : Number(ranged[3]);
    if (start >= 1 && (end === undefined || end >= start)) {
      return {
        anchor: {
          kind: "file",
          path: ranged[1],
          start,
          ...(end !== undefined && end > start ? { end } : {}),
        },
        excerpt,
      };
    }
  }
  if (/^\S(?:[^\n]*\S)?$/.test(label) && !/\s{2}/.test(label) && FILE_LIKE.test(label)) {
    return { anchor: { kind: "file", path: label }, excerpt };
  }
  return { excerpt: quote };
}
