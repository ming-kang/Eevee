import { TicketId, type WorkerId } from "./ids.ts";
import { plainText } from "./markdown-text.ts";
import type { RunFailureSummary } from "./schemas/common.ts";
import type { TicketMatch } from "./schemas/events.ts";
import type { RouterQuestion } from "./schemas/question.ts";
import { ticketTitle } from "./schemas/ticket.ts";

type SearchableTicket = {
  readonly id: TicketId;
  readonly content: string;
  readonly title?: string;
  readonly updatedAt: number;
};

type Passage = Pick<TicketMatch, "where" | "workerId"> & { readonly text?: string };

export type TicketHit<T> = { readonly ticket: T; readonly match?: TicketMatch };

type SearchedWorker = {
  readonly id: WorkerId;
  readonly title: string;
  readonly summary?: string;
  readonly failure?: RunFailureSummary;
};

export function ticketSearchId(query: string): TicketId | undefined {
  const text = query.trim().toLowerCase();
  const id = /^\d+$/.test(text) ? `t-${text}` : text;
  return TicketId.is(id) ? id : undefined;
}

export function ticketSearchText(
  ticket: { readonly content: string },
  workers: readonly SearchedWorker[],
  questions: readonly RouterQuestion[],
): Passage[] {
  return [
    { where: "content", text: ticket.content },
    ...questions.flatMap(({ items }) =>
      items.map(({ question }): Passage => ({ where: "question", text: question })),
    ),
    ...workers.flatMap(({ id, title, summary, failure }) =>
      [summary, failure?.reason, failure?.detail, title, id].map(
        (text): Passage => ({ where: "worker", workerId: id, text }),
      ),
    ),
  ];
}

const SNIPPET_LEAD = 12;
const SNIPPET_CHARS = 140;

function snippetAround(text: string, words: readonly string[]) {
  const plain = plainText(text).replace(/\s+/g, " ").trim();
  const hits = words.map((word) => plain.toLowerCase().indexOf(word)).filter((at) => at >= 0);
  const start = Math.max(0, Math.min(...hits, plain.length) - SNIPPET_LEAD);
  const from = hits.length && start > 3 ? start : 0;
  const cut = plain.slice(from, from + SNIPPET_CHARS);
  return `${from ? "…" : ""}${cut}${from + SNIPPET_CHARS < plain.length ? "…" : ""}`;
}

function bestMatch(
  ticketId: TicketId,
  passages: readonly Passage[],
  words: readonly string[],
): TicketMatch | undefined {
  const score = ({ text }: Passage) => {
    const haystack = text?.toLowerCase() ?? "";
    return words.filter((word) => haystack.includes(word)).length;
  };
  const best = passages.reduce<{ passage?: Passage; found: number }>(
    (held, passage) => {
      const found = score(passage);
      return found > held.found ? { passage, found } : held;
    },
    { found: 0 },
  ).passage;
  if (!best?.text) return undefined;
  const { text, ...place } = best;
  return { ticketId, ...place, text: snippetAround(text, words) };
}

export function searchTicketRows<T extends SearchableTicket>(
  tickets: readonly T[],
  query: string,
  passages: (ticket: T) => readonly Passage[],
): TicketHit<T>[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const id = ticketSearchId(query);
  const matches = (haystack: string) => words.every((word) => haystack.includes(word));
  const ranked = tickets.flatMap((ticket): (TicketHit<T> & { rank: number })[] => {
    const title = ticket.title ?? ticketTitle(ticket.content);
    const heading = `${ticket.id}\n${title}`.toLowerCase();
    if (ticket.id === id) return [{ ticket, rank: 0 }];
    if (matches(heading)) return [{ ticket, rank: 1 }];
    const found = passages(ticket);
    if (!matches([heading, ...found.map(({ text }) => text)].join("\n").toLowerCase())) return [];
    const missing = words.filter((word) => !heading.includes(word));
    const match = bestMatch(ticket.id, found, missing);
    return [{ ticket, rank: 2, ...(match && { match }) }];
  });
  return ranked
    .sort((a, b) => a.rank - b.rank || b.ticket.updatedAt - a.ticket.updatedAt)
    .map(({ ticket, match }) => ({ ticket, ...(match && { match }) }));
}
