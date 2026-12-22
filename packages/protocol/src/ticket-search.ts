import { TicketId } from "./ids.ts";
import type { RunFailureSummary } from "./schemas/common.ts";
import type { RouterQuestion } from "./schemas/question.ts";
import type { TicketAcceptance, TicketTodo } from "./schemas/ticket.ts";

export type SearchableTicket = {
  readonly id: TicketId;
  readonly title: string;
  readonly updatedAt: number;
};

type SearchedWorker = {
  readonly id: string;
  readonly title: string;
  readonly progress?: string;
  readonly summary?: string;
  readonly failure?: RunFailureSummary;
};

export function ticketSearchId(query: string): TicketId | undefined {
  const text = query.trim().toLowerCase();
  const id = /^\d+$/.test(text) ? `t-${text}` : text;
  return TicketId.is(id) ? id : undefined;
}

export function ticketSearchText(
  ticket: {
    readonly body?: string;
    readonly todos: readonly TicketTodo[];
    readonly acceptance?: TicketAcceptance;
  },
  workers: readonly SearchedWorker[],
  questions: readonly RouterQuestion[],
): (string | undefined)[] {
  return [
    ticket.body,
    ...ticket.todos.map(({ text }) => text),
    ...questions.flatMap(({ items }) => items.map(({ question }) => question)),
    ticket.acceptance?.conclusion,
    ...(ticket.acceptance?.artifacts?.flatMap((item) => [
      item.title,
      item.detail,
      item.path,
      item.href,
    ]) ?? []),
    ...workers.flatMap((worker) => [
      worker.id,
      worker.title,
      worker.progress,
      worker.summary,
      worker.failure?.detail,
    ]),
  ];
}

export function searchTicketRows<T extends SearchableTicket>(
  tickets: readonly T[],
  query: string,
  text: (ticket: T) => readonly (string | undefined)[],
): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const id = ticketSearchId(query);
  const matches = (haystack: string) => words.every((word) => haystack.includes(word));
  const ranked = tickets.flatMap((ticket) => {
    const heading = `${ticket.id}\n${ticket.title}`.toLowerCase();
    const rank =
      ticket.id === id
        ? 0
        : matches(heading)
          ? 1
          : matches([heading, ...text(ticket)].join("\n").toLowerCase())
            ? 2
            : undefined;
    return rank === undefined ? [] : [{ ticket, rank }];
  });
  return ranked
    .sort((a, b) => a.rank - b.rank || b.ticket.updatedAt - a.ticket.updatedAt)
    .map(({ ticket }) => ticket);
}
