import {
  firstHttpUrl,
  isClosedTicket,
  plainText,
  type QuestionId,
  type RouterQuestion,
  type RunFailureSummary,
  type TicketSummary as Ticket,
  type TicketId,
  type TicketWorkerProgress,
  type WorkerStatus,
} from "@eevee/protocol";
import { hasOpenWork } from "./board.ts";
import { type BoardOrder, sortByPlacement, sortByRecency } from "./board-order.ts";

const RECENT_CLOSED_LIMIT = 5;
const QUESTION_SUBJECT_CHARACTERS = 160;

export type BoardListAction =
  | { readonly kind: "question"; readonly id: QuestionId }
  | { readonly kind: "tasks" }
  | { readonly kind: "link"; readonly href: string };

export type BoardListMessage =
  | { readonly kind: "question"; readonly text: string }
  | { readonly kind: "acceptance"; readonly text?: string }
  | {
      readonly kind: "worker";
      readonly status: WorkerStatus;
      readonly title: string;
      readonly progress?: string;
      readonly more: number;
    }
  | { readonly kind: "reply"; readonly title: string; readonly text?: string }
  | { readonly kind: "blocked"; readonly text?: string }
  | { readonly kind: "failure"; readonly title: string; readonly failure?: RunFailureSummary }
  | { readonly kind: "preview"; readonly text?: string };

type BoardListContent = {
  readonly message: BoardListMessage;
  readonly actions: readonly BoardListAction[];
};

type BoardStanding = "question" | "blocked" | "active" | "idle" | "aside" | "closed";

function boardStanding(ticket: Ticket, waiting: ReadonlySet<TicketId | undefined>): BoardStanding {
  if (waiting.has(ticket.id)) return "question";
  if (isClosedTicket(ticket)) return "closed";
  if (ticket.status === "blocked") return ticket.aside ? "aside" : "blocked";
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
    attention: [...placed("question"), ...placed("blocked")],
    active: placed("active"),
    idle: placed("idle"),
    aside: sortByRecency(standings.get("aside") ?? []),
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

function selectedWorker(workers: readonly TicketWorkerProgress[] | undefined) {
  if (!workers?.length) return undefined;
  return workers.find((worker) => worker.progress?.trim()) ?? workers[0];
}

function withTaskAndLinkActions(ticket: Ticket, href: string | undefined): BoardListAction[] {
  const actions: BoardListAction[] = [];
  if (ticket.activeTasks > 0) actions.push({ kind: "tasks" });
  if (href) actions.push({ kind: "link", href });
  return actions;
}

export function boardListContent(
  ticket: Ticket,
  questions: readonly RouterQuestion[],
): BoardListContent {
  const pending = pendingBoardQuestion(ticket.id, questions);
  if (pending) {
    return {
      message: { kind: "question", text: questionSubject(pending) },
      actions: [{ kind: "question", id: pending.id }],
    };
  }

  if (ticket.accepted) {
    const { text, href } = ticket.accepted;
    return {
      message: { kind: "acceptance", ...(text && { text }) },
      actions: href ? [{ kind: "link", href }] : [],
    };
  }

  if (ticket.status === "blocked") {
    return {
      message: { kind: "blocked", text: ticket.blockedReason },
      actions: withTaskAndLinkActions(ticket, firstHttpUrl(ticket.blockedReason)),
    };
  }

  const worker = selectedWorker(ticket.workerProgress);
  if (worker) {
    return {
      message: {
        kind: "worker",
        title: worker.title.trim(),
        status: worker.status,
        progress: worker.progress?.trim() || undefined,
        more: Math.max(0, (ticket.workerProgress?.length ?? 1) - 1),
      },
      actions: withTaskAndLinkActions(ticket, firstHttpUrl(worker.progress)),
    };
  }

  const actions = withTaskAndLinkActions(ticket, undefined);
  if (ticket.lastWorker) {
    const { title, text, failure } = ticket.lastWorker;
    return {
      message:
        ticket.activity === "failed"
          ? { kind: "failure", title, ...(failure && { failure }) }
          : { kind: "reply", title, ...(text && { text }) },
      actions,
    };
  }
  return {
    message: { kind: "preview", text: plainText(ticket.preview ?? "") || undefined },
    actions,
  };
}

export function ticketTodoProgress(ticket: Pick<Ticket, "todos">) {
  return {
    completed: ticket.todos.filter((todo) => todo.done).length,
    total: ticket.todos.length,
  };
}
