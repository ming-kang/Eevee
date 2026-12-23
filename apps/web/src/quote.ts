import { MAX_SERIAL, type QuoteAnchor, WorkerId } from "@eevee/protocol";

export {
  type Annotation,
  annotationBlock,
  isAnnotation,
  type QuoteAnchor,
  splitAnnotations,
} from "@eevee/protocol";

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

export type MessageFocus = Extract<QuoteAnchor, { kind: "message" }>;
export const QUOTE_INTENTS = [
  ["ask", "Ask Router"],
  ["draft", "Add to draft"],
] as const;
export type QuoteIntent = (typeof QUOTE_INTENTS)[number][0];
export type Quote = (
  text: string,
  source?: QuoteAnchor,
  point?: { x: number; y: number },
  intent?: QuoteIntent,
) => void;

export function quoteAnchorLabel(anchor: QuoteAnchor) {
  if (anchor.kind === "ticket")
    return `${anchor.title} · v${anchor.specVersion}${anchor.todoId ? ` · ${anchor.todoId}` : ""}`;
  if (anchor.kind === "delivery")
    return `${anchor.ticketId} · #${anchor.revision}${anchor.item ? ` · ${anchor.item}` : ""}`;
  if (anchor.kind === "report") return `${anchor.ticketId} · ${anchor.workerId}/report`;
  if (anchor.kind === "message") {
    if (!anchor.ticketId) return `Router · ${anchor.key}`;
    const worker =
      anchor.conversationId <= MAX_SERIAL ? WorkerId.from(anchor.conversationId) : anchor.ticketId;
    return `${worker} · ${anchor.key}`;
  }
  const revision = anchor.revision ? ` (${anchor.revision})` : "";
  if (anchor.page !== undefined) return `${anchor.path} · p. ${anchor.page}`;
  if (anchor.start === undefined) return anchor.path + revision;
  const end = anchor.end !== undefined && anchor.end > anchor.start ? `-${anchor.end}` : "";
  return `${anchor.path}:${anchor.start}${end}${revision}`;
}

const ANCHOR_LINE = /^`([^`\n]+)`$/;
const FILE_ANCHOR = /^(\S(?:.*\S)?)(?::(\d+)(?:-(\d+))?)$/;
const FILE_LIKE = /[\\/]|\.[\p{L}\p{N}]+$/u;

export function parseQuoteAnchor(quote: string): { anchor?: QuoteAnchor; excerpt: string } {
  const normalized = quote.replace(/\r\n?/g, "\n");
  const newline = normalized.indexOf("\n");
  const first = (newline < 0 ? normalized : normalized.slice(0, newline)).trim();
  const excerpt = newline < 0 ? "" : normalized.slice(newline + 1).trim();
  const label = ANCHOR_LINE.exec(first)?.[1]?.trim();
  if (!label) return { excerpt: quote };
  if (/^eevee:/i.test(label)) return { excerpt: quote };
  const historical = label.endsWith(" (HEAD)");
  const source = historical ? label.slice(0, -" (HEAD)".length) : label;
  const ranged = FILE_ANCHOR.exec(source);
  if (ranged?.[1] && ranged[2]) {
    const start = Number(ranged[2]);
    const end = ranged[3] === undefined ? undefined : Number(ranged[3]);
    if (start >= 1 && (end === undefined || end >= start)) {
      return {
        anchor: {
          kind: "file",
          path: ranged[1],
          ...(historical ? { revision: "HEAD" } : {}),
          start,
          ...(end !== undefined && end > start ? { end } : {}),
        },
        excerpt,
      };
    }
  }
  if (/^\S(?:[^\n]*\S)?$/.test(source) && !/\s{2}/.test(source) && FILE_LIKE.test(source)) {
    return {
      anchor: { kind: "file", path: source, ...(historical ? { revision: "HEAD" } : {}) },
      excerpt,
    };
  }
  return { excerpt: quote };
}
