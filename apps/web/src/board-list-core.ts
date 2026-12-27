import {
  firstHttpUrl,
  isClosedTicket,
  plainText,
  type QuestionId,
  type RouterQuestion,
  type RunFailureSummary,
  type TicketSummary as Ticket,
  type TicketId,
} from "@eevee/protocol";
import { hasOpenWork } from "./board.ts";
import { type BoardOrder, sortByPlacement, sortByRecency } from "./board-order.ts";
import type { Translate } from "./i18n-core.ts";
import { failureSummary } from "./run-feedback.ts";

const RECENT_CLOSED_LIMIT = 5;
const QUESTION_SUBJECT_CHARACTERS = 160;

export type BoardListAction =
  | { readonly kind: "question"; readonly id: QuestionId }
  | { readonly kind: "tasks" }
  | { readonly kind: "link"; readonly href: string };

export type BoardListMessage =
  | { readonly kind: "question"; readonly text: string }
  | { readonly kind: "reply"; readonly title: string; readonly text?: string }
  | { readonly kind: "failure"; readonly title: string; readonly failure?: RunFailureSummary }
  | { readonly kind: "preview"; readonly text?: string };

type BoardListContent = {
  readonly message: BoardListMessage;
  readonly actions: readonly BoardListAction[];
};

type BoardStanding = "question" | "active" | "idle" | "closed";

function boardStanding(ticket: Ticket, waiting: ReadonlySet<TicketId | undefined>): BoardStanding {
  if (isClosedTicket(ticket)) return "closed";
  if (waiting.has(ticket.id)) return "question";
  return hasOpenWork(ticket) ? "active" : "idle";
}

export function boardTicketGroups(
  tickets: readonly Ticket[],
  questions: readonly RouterQuestion[],
  order: BoardOrder,
  recentLimit = RECENT_CLOSED_LIMIT,
) {
  const waiting = new Set(
    questions.filter(({ status }) => status === "pending").map(({ ticketId }) => ticketId),
  );
  const standings = Map.groupBy(tickets, (ticket) => boardStanding(ticket, waiting));
  const zones = new Map<TicketId, readonly TicketId[]>();
  const placed = (standing: BoardStanding) => {
    const sorted = sortByPlacement(standings.get(standing) ?? [], order);
    const ids = Map.groupBy(
      sorted.map(({ id }) => id),
      (id) => order.pinned.includes(id),
    );
    for (const zone of ids.values()) for (const id of zone) zones.set(id, zone);
    return sorted;
  };
  const closed = sortByRecency(standings.get("closed") ?? []);
  const limit = Math.max(0, recentLimit);
  return {
    attention: placed("question"),
    active: placed("active"),
    idle: placed("idle"),
    recent: closed.slice(0, limit),
    earlier: closed.slice(limit),
    zones,
  };
}

function pendingBoardQuestion(
  ticketId: TicketId,
  questions: readonly RouterQuestion[],
): RouterQuestion | undefined {
  return questions
    .filter((question) => question.ticketId === ticketId && question.status === "pending")
    .sort(
      (left, right) =>
        right.updatedAt - left.updatedAt ||
        right.createdAt - left.createdAt ||
        left.id.localeCompare(right.id),
    )[0];
}

export function boardListTimestamp(ticket: Pick<Ticket, "closedAt" | "updatedAt">): number {
  return ticket.closedAt ?? ticket.updatedAt;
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

export function boardListContent(
  ticket: Ticket,
  questions: readonly RouterQuestion[],
): BoardListContent {
  if (isClosedTicket(ticket)) {
    return { message: { kind: "preview" }, actions: [] };
  }

  const pending = pendingBoardQuestion(ticket.id, questions);
  if (pending) {
    return {
      message: { kind: "question", text: questionSubject(pending) },
      actions: [{ kind: "question", id: pending.id }],
    };
  }

  const actions: BoardListAction[] = [];
  if (ticket.activeTasks > 0) actions.push({ kind: "tasks" });

  if (ticket.lastWorker?.failure) {
    const { title, failure } = ticket.lastWorker;
    return { message: { kind: "failure", title, failure }, actions };
  }
  if (ticket.activity !== "running" && ticket.lastWorker?.text) {
    const { title, text } = ticket.lastWorker;
    const href = firstHttpUrl(text);
    if (href) actions.push({ kind: "link", href });
    return { message: { kind: "reply", title, text }, actions };
  }
  const text = plainText(ticket.preview ?? "");
  return {
    message: { kind: "preview", ...(text && { text }) },
    actions,
  };
}

const TITLE_SEPARATORS = /^\s*[:：,，;；\-—–·|]/u;
const TITLE_SEPARATOR_RUN = /^[\s:：,，;；\-—–·|]+/u;

function withoutRepeatedTitle(text: string | undefined, title: string): string | undefined {
  const trimmed = text?.trim();
  if (!trimmed) return undefined;
  const cleanTitle = title.trim();
  if (!cleanTitle) return trimmed;
  if (trimmed.toLowerCase() === cleanTitle.toLowerCase()) return undefined;
  if (trimmed.toLowerCase().startsWith(cleanTitle.toLowerCase())) {
    const rest = trimmed.slice(cleanTitle.length);
    if (TITLE_SEPARATORS.test(rest)) {
      return rest.replace(TITLE_SEPARATOR_RUN, "").trim() || undefined;
    }
  }
  return trimmed;
}

export function boardListSummaryText(
  message: BoardListMessage,
  title: string,
  t: Translate,
): string | undefined {
  if (message.kind === "question") return message.text;
  if (message.kind === "failure")
    return message.failure ? failureSummary(message.failure, t) : message.title;
  if (message.kind === "reply") {
    return withoutRepeatedTitle(withoutRepeatedTitle(message.text, message.title), title);
  }
  return withoutRepeatedTitle(message.text, title);
}
