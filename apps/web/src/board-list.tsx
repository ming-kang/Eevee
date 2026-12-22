import type {
  ProjectId,
  QuestionId,
  RouterQuestion,
  TicketSummary as Ticket,
  TicketId,
} from "@eevee/protocol";
import {
  ArrowUpRight,
  ChevronDown,
  GripVertical,
  KanbanSquare,
  MessageSquareText,
  Pin,
  PinOff,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { type BoardSelection, workerStatusLabel } from "./board.ts";
import {
  type BoardListAction,
  type BoardListMessage,
  boardListActionSelection,
  boardListContent,
  boardTicketGroups,
  filterBoardTickets,
  ticketTodoProgress,
} from "./board-list-core.ts";
import {
  type BoardOrder,
  loadBoardOrder,
  moveTicket,
  saveBoardOrder,
  togglePin,
} from "./board-order.ts";
import { TicketStateIcon, TicketStatus } from "./board-shared.tsx";
import { useI18n } from "./i18n.tsx";
import type { Translate } from "./i18n-core.ts";
import { useReadingMemory, useViewState } from "./navigation.ts";
import { type ProjectHistoryLoader, useNow } from "./project-events.tsx";
import { shortAge } from "./project-events-core.ts";
import { failureSummary } from "./run-feedback.ts";
import { ErrorLine } from "./ui.tsx";

const AGE_TICK_MS = 30_000;

function messageText(message: BoardListMessage, t: Translate): string | undefined {
  if (message.kind === "stuck") return message.failure && failureSummary(message.failure, t);
  if (message.kind === "worker")
    return [message.title, message.progress].filter(Boolean).join(": ");
  return message.text || (message.kind === "services" ? t("Background tasks") : undefined);
}

export function BoardList({
  projectId,
  tickets,
  questions,
  ticketsHistory,
  selection,
  open,
  openQuestion,
  visitDraft,
}: {
  projectId: ProjectId;
  tickets: Ticket[];
  questions: readonly RouterQuestion[];
  ticketsHistory?: ProjectHistoryLoader;
  selection?: BoardSelection;
  open: (selection: BoardSelection) => void;
  openQuestion: (id: QuestionId) => void;
  visitDraft: () => void;
}) {
  const { t, locale } = useI18n();
  const [earlierOpen, setEarlierOpen] = useViewState("board:earlier", false);
  const [query, setQuery] = useViewState("board:query", "");
  const reader = useReadingMemory<HTMLElement>("board");
  const search = useRef<HTMLInputElement>(null);
  const now = useNow(AGE_TICK_MS);
  const rowId = useId();
  const [boardOrder, setBoardOrder] = useState<BoardOrder>(() => loadBoardOrder(projectId));
  const [dragId, setDragId] = useState<TicketId>();
  const [dropId, setDropId] = useState<TicketId>();
  function applyOrder(next: BoardOrder) {
    setBoardOrder(next);
    saveBoardOrder(projectId, next);
  }

  const { attention, active, drafts, recent, earlier, zones } = useMemo(
    () => boardTicketGroups(tickets, questions, boardOrder),
    [tickets, questions, boardOrder],
  );
  const filtered = useMemo(
    () => filterBoardTickets(tickets, query, questions),
    [tickets, query, questions],
  );

  const hasMoreTickets = Boolean(ticketsHistory?.hasMore);

  if (!tickets.length && !hasMoreTickets) {
    return (
      <section className="inspector-empty scroll" aria-label={t("Board")}>
        <KanbanSquare aria-hidden="true" />
        <h2>{t("No tickets yet")}</h2>
        <p>
          {t(
            "Tell the Router what you want done. It opens tickets for the work and keeps them updated here.",
          )}
        </p>
        <button type="button" className="button" onClick={visitDraft}>
          <MessageSquareText /> {t("Message Router")}
        </button>
      </section>
    );
  }

  const loadMoreTickets = hasMoreTickets && ticketsHistory && (
    <>
      <ErrorLine message={ticketsHistory.error} />
      <button
        type="button"
        className="transcript-action timeline-earlier"
        disabled={ticketsHistory.loading}
        onClick={() => void ticketsHistory.loadMore()}
      >
        {ticketsHistory.loading
          ? t("Loading…")
          : ticketsHistory.error
            ? t("Retry")
            : t("Load earlier tickets")}
      </button>
    </>
  );

  function actionLabel(item: BoardListAction): string {
    if (item.kind === "services") return t("Manage services");
    if (item.kind === "delivery") return t("View delivery");
    if (item.kind === "link") return t("Open link");
    return t("Answer");
  }

  function runAction(ticketId: TicketId, item: BoardListAction) {
    if (item.kind === "question") {
      openQuestion(item.id);
      return;
    }
    const next = boardListActionSelection(ticketId, item);
    if (next) open(next);
  }

  function endDrag() {
    setDragId(undefined);
    setDropId(undefined);
  }

  function ticketCard(ticket: Ticket, impliedStatus?: Ticket["status"]) {
    const { message, actions } = boardListContent(ticket, questions);
    const todos = ticketTodoProgress(ticket);
    const showTodos = todos.total > 0 && ticket.status !== "done";
    const pinned = boardOrder.pinned.includes(ticket.id);
    const waitingForUser = message.kind === "question";
    const text = messageText(message, t);
    const moreWorkers = message.kind === "worker" ? message.more : 0;
    const zone = filtered ? undefined : zones.get(ticket.id);
    const reorderable = zone !== undefined && zone.length > 1;
    const position = zone?.indexOf(ticket.id) ?? -1;
    const drop =
      zone && dragId && dragId !== ticket.id && zone.includes(dragId)
        ? {
            side: zone.indexOf(dragId) < position ? "after" : "before",
            order: moveTicket(boardOrder, zone, dragId, position),
          }
        : undefined;
    const summaryId = `${rowId}-${ticket.id}`;
    return (
      <article
        className="ticket-row"
        data-dragging={(zone && dragId === ticket.id) || undefined}
        data-drop={dropId === ticket.id ? drop?.side : undefined}
        key={ticket.id}
        onDragOver={
          drop
            ? (event) => {
                event.preventDefault();
                setDropId(ticket.id);
              }
            : undefined
        }
        onDragLeave={
          drop
            ? (event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                  setDropId((current) => (current === ticket.id ? undefined : current));
              }
            : undefined
        }
        onDrop={
          drop
            ? (event) => {
                event.preventDefault();
                applyOrder(drop.order);
                endDrag();
              }
            : undefined
        }
      >
        {reorderable && (
          <button
            type="button"
            className="icon ticket-grip"
            draggable
            aria-label={t("Drag to reorder ticket")}
            aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
            title={t("Drag to reorder ticket")}
            onDragStart={(event) => {
              setDragId(ticket.id);
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", ticket.id);
            }}
            onDragEnd={endDrag}
            onKeyDown={(event) => {
              if (!event.altKey || event.ctrlKey || event.metaKey) return;
              const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
              if (!step) return;
              event.preventDefault();
              const next = moveTicket(boardOrder, zone, ticket.id, position + step);
              if (next === boardOrder) return;
              applyOrder(next);
              const grip = event.currentTarget;
              requestAnimationFrame(() => grip.focus({ preventScroll: true }));
            }}
          >
            <GripVertical />
          </button>
        )}
        <TicketStateIcon status={ticket.status} waitingForUser={waitingForUser} />
        <button
          type="button"
          className="ticket-open"
          title={[ticket.title, text].filter(Boolean).join("\n")}
          aria-label={ticket.title}
          aria-describedby={summaryId}
          aria-current={selection?.id === ticket.id}
          onClick={() => open({ id: ticket.id })}
        >
          <span className="ticket-title">{ticket.title}</span>
        </button>
        <span className="ticket-age">
          {pinned && <Pin aria-hidden="true" />}
          <time dateTime={new Date(ticket.updatedAt).toISOString()}>
            {shortAge(ticket.updatedAt, now, locale)}
          </time>
        </span>
        <div className="ticket-summary">
          <span id={summaryId} className="ticket-preview">
            <span
              className={ticket.status === impliedStatus && !waitingForUser ? "sr-only" : undefined}
            >
              {message.kind === "worker" && message.phase ? (
                <span className="ticket-status" data-status={ticket.status}>
                  {t(workerStatusLabel({ status: ticket.status, phase: message.phase }))}
                </span>
              ) : (
                <TicketStatus status={ticket.status} waitingForUser={waitingForUser} />
              )}{" "}
            </span>
            {text}
          </span>
          {(showTodos || moreWorkers > 0 || actions.length > 0) && (
            <div className="ticket-side">
              {showTodos && (
                <span className="ticket-todo-count" title={t("To-dos")}>
                  <progress value={todos.completed} max={todos.total} aria-label={t("To-dos")} />
                  {todos.completed}/{todos.total}
                </span>
              )}
              {moreWorkers > 0 && (
                <span>
                  {moreWorkers === 1
                    ? t("1 more Worker")
                    : t("{count} more Workers", { count: moreWorkers })}
                </span>
              )}
              {actions.length > 0 && (
                <span className="board-list-item-actions">
                  {actions.map((item) => {
                    const label = actionLabel(item);
                    const key =
                      item.kind === "question"
                        ? item.id
                        : item.kind === "delivery"
                          ? `delivery-${item.revision}-${item.item ?? ""}`
                          : item.kind === "link"
                            ? item.href
                            : item.kind;
                    return item.kind === "link" ? (
                      <a
                        key={key}
                        className="board-list-action"
                        href={item.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={label}
                        title={label}
                      >
                        {actions.length === 1 && label}
                        <ArrowUpRight aria-hidden="true" />
                      </a>
                    ) : (
                      <button
                        key={key}
                        type="button"
                        className="board-list-action"
                        data-primary={item.kind === "question" || undefined}
                        onClick={() => runAction(ticket.id, item)}
                      >
                        {label}
                      </button>
                    );
                  })}
                </span>
              )}
            </div>
          )}
        </div>
        {zone && (
          <button
            type="button"
            className="icon ticket-pin"
            data-pinned={pinned || undefined}
            aria-pressed={pinned}
            aria-label={t(pinned ? "Unpin ticket" : "Pin ticket")}
            title={t(pinned ? "Unpin ticket" : "Pin ticket")}
            onClick={() =>
              applyOrder({
                order: boardOrder.order,
                pinned: togglePin(boardOrder.pinned, ticket.id),
              })
            }
          >
            {pinned ? <PinOff /> : <Pin />}
          </button>
        )}
      </article>
    );
  }

  function ticketGroup(label: string, group: readonly Ticket[], impliedStatus?: Ticket["status"]) {
    if (!group.length) return null;
    return (
      <section className="board-list-section" aria-label={label}>
        <h2 className="board-list-heading">
          {label}
          <span className="board-group-count">{group.length}</span>
        </h2>
        {group.map((ticket) => ticketCard(ticket, impliedStatus))}
      </section>
    );
  }

  return (
    <section className="board-list pane" aria-label={t("Board")}>
      <div className="inspector-tools">
        <div className="inspector-search board-search">
          <Search aria-hidden="true" />
          <input
            ref={search}
            type="search"
            value={query}
            placeholder={t("Search tickets, questions, files…")}
            aria-label={t("Search tickets")}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query && (
            <button
              type="button"
              className="icon"
              aria-label={t("Clear search")}
              onClick={() => {
                setQuery("");
                search.current?.focus();
              }}
            >
              <X />
            </button>
          )}
        </div>
        {!filtered && (boardOrder.order.length > 0 || boardOrder.pinned.length > 0) && (
          <button
            type="button"
            className="icon ticket-order-reset"
            aria-label={t("Reset ticket order")}
            title={t("Reset ticket order")}
            onClick={() => applyOrder({ order: [], pinned: [] })}
          >
            <RotateCcw />
          </button>
        )}
      </div>
      <div key={query} ref={reader} className="board-list-content scroll">
        {filtered ? (
          <section className="board-list-section" aria-label={t("Matching tickets")}>
            <h2 className="board-list-heading">
              {t("Matching tickets")}
              <span className="board-group-count">{filtered.length}</span>
            </h2>
            {filtered.length > 0 ? (
              filtered.map((ticket) => ticketCard(ticket))
            ) : (
              <p className="board-search-empty">{t("No matching tickets.")}</p>
            )}
            {loadMoreTickets}
          </section>
        ) : (
          <>
            {ticketGroup(t("Needs attention"), attention)}
            {ticketGroup(t("In progress"), active)}
            {ticketGroup(t("Not started"), drafts, "draft")}
            {ticketGroup(t("Recently finished"), recent, "done")}
            {(earlier.length > 0 || hasMoreTickets) && (
              <section
                className="board-list-section board-list-earlier"
                aria-label={t("Earlier work")}
              >
                <button
                  type="button"
                  className="board-group"
                  aria-expanded={earlierOpen}
                  onClick={() => {
                    const next = !earlierOpen;
                    setEarlierOpen(next);
                    if (
                      next &&
                      !earlier.length &&
                      ticketsHistory?.hasMore &&
                      !ticketsHistory.loading
                    ) {
                      void ticketsHistory.loadMore();
                    }
                  }}
                >
                  {t("Earlier work")}
                  <span className="board-group-count">
                    {hasMoreTickets ? `${earlier.length}+` : earlier.length}
                  </span>
                  <ChevronDown />
                </button>
                {earlierOpen && (
                  <>
                    {earlier.map((ticket) => ticketCard(ticket, "done"))}
                    {loadMoreTickets}
                  </>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </section>
  );
}
