import type { InboxItem, TicketSummary as Ticket, TicketWorkerProgress } from "@eevee/protocol";
import type { BoardSelection } from "./board.ts";
import { type BoardOrder, sortDoneTickets, sortOpenTickets } from "./board-order.ts";
import { inboxSubject } from "./inbox-index.ts";
import { plainText } from "./markdown-text.ts";

export const RECENT_DELIVERY_LIMIT = 5;

export type BoardListAction =
  | { readonly kind: "inbox"; readonly item: InboxItem }
  | { readonly kind: "services" }
  | { readonly kind: "report"; readonly run: number }
  | { readonly kind: "link"; readonly href: string };

export type BoardListMessage =
  | { readonly kind: "inbox"; readonly text: string }
  | { readonly kind: "acceptance"; readonly text?: string }
  | {
      readonly kind: "worker";
      readonly title: string;
      readonly progress?: string;
      readonly more: number;
    }
  | { readonly kind: "services"; readonly text?: string }
  | { readonly kind: "failure"; readonly text?: string }
  | { readonly kind: "preview"; readonly text?: string };

export type BoardListContent = {
  readonly message: BoardListMessage;
  readonly actions: readonly BoardListAction[];
};

export function boardTicketGroups(
  tickets: readonly Ticket[],
  order: BoardOrder,
  recentLimit = RECENT_DELIVERY_LIMIT,
) {
  const closed = sortDoneTickets(tickets);
  const delivered = closed.filter(
    (ticket) => ticket.status === "done" && ticket.acceptance !== undefined,
  );
  const recent = delivered.slice(0, Math.max(0, recentLimit));
  const recentIds = new Set(recent.map((ticket) => ticket.id));
  return {
    ongoing: sortOpenTickets(tickets, order),
    recent,
    earlier: closed.filter((ticket) => !recentIds.has(ticket.id)),
  };
}

function inboxPriority(item: InboxItem): number {
  if (item.kind === "failure") return 0;
  if (item.kind === "question") return 1;
  return 2;
}

export function pendingBoardInbox(
  ticketId: string,
  inbox: readonly InboxItem[],
): InboxItem | undefined {
  return inbox
    .filter((item) => item.ticketId === ticketId && item.status === "pending")
    .sort(
      (left, right) =>
        inboxPriority(left) - inboxPriority(right) ||
        right.updatedAt - left.updatedAt ||
        right.createdAt - left.createdAt ||
        left.id.localeCompare(right.id),
    )[0];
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

export function boardListContent(ticket: Ticket, inbox: readonly InboxItem[]): BoardListContent {
  const pending = pendingBoardInbox(ticket.id, inbox);
  if (pending) {
    return {
      message: { kind: "inbox", text: inboxSubject(pending) },
      actions: [{ kind: "inbox", item: pending }],
    };
  }

  const acceptance = ticket.status === "done" ? ticket.acceptance : undefined;
  if (acceptance) {
    const actions: BoardListAction[] = [];
    const run = acceptance.runs[0];
    if (run !== undefined) actions.push({ kind: "report", run });
    const href = outcomeHttpUrl(acceptance.conclusion);
    if (href) actions.push({ kind: "link", href });
    return {
      message: {
        kind: "acceptance",
        text:
          plainText(acceptance.conclusion ?? "") || plainText(ticket.preview ?? "") || undefined,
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
        progress: worker.progress?.trim() || undefined,
        more: Math.max(0, (ticket.workerProgress?.length ?? 1) - 1),
      },
      actions: withServiceAndLinkActions(ticket, outcomeHttpUrl(worker.progress)),
    };
  }

  const actions = withServiceAndLinkActions(ticket, undefined);
  if (ticket.status === "failed") {
    return {
      message: {
        kind: "failure",
        text:
          plainText(ticket.run?.failure?.reason ?? "") ||
          plainText(ticket.preview ?? "") ||
          undefined,
      },
      actions,
    };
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
  ticketId: string,
  action: BoardListAction,
): BoardSelection | undefined {
  if (action.kind === "services") return { kind: "ticket", id: ticketId, services: true };
  if (action.kind === "report") {
    return { kind: "ticket", id: ticketId, resultFocus: { run: action.run } };
  }
  return undefined;
}

export function ticketTodoProgress(ticket: Pick<Ticket, "todos">) {
  return {
    completed: ticket.todos.filter((todo) => todo.done).length,
    total: ticket.todos.length,
  };
}
