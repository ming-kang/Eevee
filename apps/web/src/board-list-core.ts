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

function newestQuestionFirst(left: RouterQuestion, right: RouterQuestion) {
  return (
    right.updatedAt - left.updatedAt ||
    right.createdAt - left.createdAt ||
    left.id.localeCompare(right.id)
  );
}

export function pendingTicketQuestions(
  ticket: Ticket,
  questions: readonly RouterQuestion[],
): RouterQuestion[] {
  if (isClosedTicket(ticket)) return [];
  return questions
    .filter((question) => question.ticketId === ticket.id && question.status === "pending")
    .sort(newestQuestionFirst);
}

export function boardPendingQuestions(questions: readonly RouterQuestion[]) {
  const pendingQuestions = questions
    .filter(({ status }) => status === "pending")
    .sort(newestQuestionFirst);
  const pendingByTicket = new Map<TicketId, RouterQuestion[]>();
  for (const question of pendingQuestions) {
    if (!question.ticketId) continue;
    const group = pendingByTicket.get(question.ticketId);
    if (group) group.push(question);
    else pendingByTicket.set(question.ticketId, [question]);
  }
  return { pendingQuestions, pendingByTicket };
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
