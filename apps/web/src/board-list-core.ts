import {
  isClosedTicket,
  type QuestionId,
  type RouterQuestion,
  type RunFailureSummary,
  type TicketSummary as Ticket,
  type TicketId,
  type TicketWorkerProgress,
} from "@eevee/protocol";
import type { BoardSelection } from "./board.ts";
import { type BoardOrder, sortByPlacement, sortByRecency } from "./board-order.ts";
import { plainText } from "./markdown-text.ts";

const RECENT_CLOSED_LIMIT = 5;
const QUESTION_SUBJECT_CHARACTERS = 160;

export type BoardListAction =
  | { readonly kind: "question"; readonly id: QuestionId }
  | { readonly kind: "services" }
  | { readonly kind: "delivery"; readonly revision: number; readonly item?: number }
  | { readonly kind: "link"; readonly href: string };

export type BoardListMessage =
  | { readonly kind: "question"; readonly text: string }
  | { readonly kind: "acceptance"; readonly text?: string }
  | {
      readonly kind: "worker";
      readonly phase?: TicketWorkerProgress["phase"];
      readonly title: string;
      readonly progress?: string;
      readonly more: number;
    }
  | { readonly kind: "services"; readonly text?: string }
  | { readonly kind: "stuck"; readonly failure?: RunFailureSummary }
  | { readonly kind: "preview"; readonly text?: string };

type BoardListContent = {
  readonly message: BoardListMessage;
  readonly actions: readonly BoardListAction[];
};

type BoardStanding = "question" | "failed" | "blocked" | "active" | "draft" | "closed";

const ACTIVE_STANDINGS: ReadonlySet<Ticket["status"]> = new Set(["running", "stopping", "review"]);

function boardStanding(ticket: Ticket, waiting: ReadonlySet<TicketId | undefined>): BoardStanding {
  if (waiting.has(ticket.id)) return "question";
  if (isClosedTicket(ticket)) return "closed";
  if (ticket.status === "failed" || ticket.status === "blocked") return ticket.status;
  return ACTIVE_STANDINGS.has(ticket.status) ? "active" : "draft";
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
    attention: [...placed("question"), ...placed("failed"), ...placed("blocked")],
    active: placed("active"),
    drafts: placed("draft"),
    recent: closed.slice(0, limit),
    earlier: closed.slice(limit),
    zones,
  };
}

export function filterBoardTickets(
  tickets: readonly Ticket[],
  query: string,
  questions: readonly RouterQuestion[] = [],
): readonly Ticket[] | undefined {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return undefined;
  return tickets
    .filter((ticket) => {
      const pending = pendingBoardQuestion(ticket.id, questions);
      const haystack = [
        pending && questionSubject(pending),
        ticket.id,
        ticket.title,
        ticket.preview,
        ticket.acceptance?.conclusion,
        ...(ticket.acceptance?.artifacts?.flatMap((item) => [item.title, item.path, item.detail]) ??
          []),
        ticket.lastDispatch?.workerId,
        ...(ticket.acceptance?.reportWorkers ?? []),
        ...(ticket.workerProgress?.flatMap((worker) => [
          worker.workerId,
          worker.title,
          worker.progress,
        ]) ?? []),
      ]
        .filter(Boolean)
        .join("\n")
        .toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    })
    .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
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

function questionSubject(question: RouterQuestion): string {
  const subject = plainText(question.items[0]?.question ?? "") || "—";
  const characters = Array.from(subject);
  return characters.length <= QUESTION_SUBJECT_CHARACTERS
    ? subject
    : `${characters
        .slice(0, QUESTION_SUBJECT_CHARACTERS - 1)
        .join("")
        .trimEnd()}…`;
}

const HTTP_URL = /https?:\/\/[^\s<>"'`“”‘’，。；：！？、]+/giu;
const TRAILING_PUNCTUATION = /[.,;:!?，。；：！？、]$/u;

function trimUrlCandidate(candidate: string): string {
  let result = candidate;
  while (TRAILING_PUNCTUATION.test(result)) result = result.slice(0, -1);
  for (const [open, close] of [
    ["(", ")"],
    ["[", "]"],
    ["{", "}"],
  ] as const) {
    const opens = result.split(open).length;
    let closes = result.split(close).length;
    while (result.endsWith(close) && closes > opens) {
      result = result.slice(0, -1);
      closes--;
    }
  }
  return result;
}

export function outcomeHttpUrl(source: string | undefined): string | undefined {
  if (!source) return undefined;
  for (const match of source.matchAll(HTTP_URL)) {
    const candidate = trimUrlCandidate(match[0]);
    if (
      candidate.split("").some((character) => {
        const code = character.charCodeAt(0);
        return code <= 31 || code === 127;
      })
    ) {
      continue;
    }
    try {
      const url = new URL(candidate);
      if (url.protocol === "http:" || url.protocol === "https:") return url.href;
    } catch {}
  }
  return undefined;
}

function selectedWorker(workers: readonly TicketWorkerProgress[] | undefined) {
  if (!workers?.length) return undefined;
  return workers.find((worker) => worker.progress?.trim()) ?? workers[0];
}

function withServiceAndLinkActions(ticket: Ticket, href: string | undefined): BoardListAction[] {
  const actions: BoardListAction[] = [];
  if (ticket.activeTasks > 0) actions.push({ kind: "services" });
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

  const acceptance = ticket.status === "done" ? ticket.acceptance : undefined;
  if (acceptance) {
    const conclusion = plainText(acceptance.conclusion ?? "");
    const artifacts = acceptance.artifacts ?? [];
    const hasOutcome = Boolean(conclusion || artifacts.length);
    const actions: BoardListAction[] = hasOutcome
      ? [{ kind: "delivery", revision: acceptance.revision }]
      : [];
    const href = outcomeHttpUrl(acceptance.conclusion) ?? artifacts.find((item) => item.href)?.href;
    if (href) actions.push({ kind: "link", href });
    const artifactSummary = artifacts.map((item) => item.title).join(" · ");
    return {
      message: {
        kind: "acceptance",
        text: conclusion || artifactSummary || undefined,
      },
      actions,
    };
  }

  const worker =
    ticket.status === "running" || ticket.status === "stopping"
      ? selectedWorker(ticket.workerProgress)
      : undefined;
  if (worker) {
    return {
      message: {
        kind: "worker",
        title: worker.title.trim(),
        ...(worker.phase && { phase: worker.phase }),
        progress: worker.progress?.trim() || undefined,
        more: Math.max(0, (ticket.workerProgress?.length ?? 1) - 1),
      },
      actions: withServiceAndLinkActions(ticket, outcomeHttpUrl(worker.progress)),
    };
  }

  const actions = withServiceAndLinkActions(ticket, undefined);
  if (ticket.status === "failed" || ticket.status === "blocked") {
    const failure = ticket.lastDispatch?.failure;
    return { message: { kind: "stuck", ...(failure && { failure }) }, actions };
  }
  if (actions.some((action) => action.kind === "services")) {
    return {
      message: { kind: "services", text: plainText(ticket.preview ?? "") || undefined },
      actions,
    };
  }
  return {
    message: { kind: "preview", text: plainText(ticket.preview ?? "") || undefined },
    actions,
  };
}

export function boardListActionSelection(
  ticketId: TicketId,
  action: BoardListAction,
): BoardSelection | undefined {
  if (action.kind === "services") return { id: ticketId, services: true };
  if (action.kind === "delivery") {
    return {
      id: ticketId,
      delivery: {
        revision: action.revision,
        ...(action.item && { item: action.item }),
      },
    };
  }
  return undefined;
}

export function ticketTodoProgress(ticket: Pick<Ticket, "todos">) {
  return {
    completed: ticket.todos.filter((todo) => todo.done).length,
    total: ticket.todos.length,
  };
}
