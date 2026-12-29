import {
  isClosedTicket,
  plainText,
  type RouterQuestion,
  type TicketSummary as Ticket,
  type TicketId,
} from "@eevee/protocol";
import { type BoardOrder, sortByPlacement, sortByRecency } from "./board-order.ts";

const QUESTION_SUBJECT_CHARACTERS = 160;

export function boardTicketGroups(tickets: readonly Ticket[], order: BoardOrder) {
  const groups = Map.groupBy(tickets, isClosedTicket);
  const closed = sortByRecency(groups.get(true) ?? []);
  return {
    open: sortByPlacement(groups.get(false) ?? [], order),
    closed: closed.sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0)),
  };
}

export function ticketZones(open: readonly Ticket[], order: BoardOrder) {
  const zones = new Map<TicketId, readonly TicketId[]>();
  const byPin = Map.groupBy(
    open.map(({ id }) => id),
    (id) => order.pinned.includes(id),
  );
  for (const zone of byPin.values()) for (const id of zone) zones.set(id, zone);
  return zones;
}

export function pendingTicketQuestions(
  ticket: Ticket,
  questions: readonly RouterQuestion[],
): RouterQuestion[] {
  if (isClosedTicket(ticket)) return [];
  return questions
    .filter((question) => question.ticketId === ticket.id && question.status === "pending")
    .sort(
      (left, right) =>
        right.updatedAt - left.updatedAt ||
        right.createdAt - left.createdAt ||
        left.id.localeCompare(right.id),
    );
}

export function routerQuestions(questions: readonly RouterQuestion[]) {
  return questions
    .filter(({ status, ticketId }) => status === "pending" && !ticketId)
    .sort((left, right) => right.createdAt - left.createdAt);
}

export function questionSubject(question: RouterQuestion): string {
  const subject = plainText(question.items[0]?.question ?? "") || "—";
  const characters = Array.from(subject);
  return characters.length <= QUESTION_SUBJECT_CHARACTERS
    ? subject
    : `${characters
        .slice(0, QUESTION_SUBJECT_CHARACTERS - 1)
        .join("")
        .trimEnd()}…`;
}
