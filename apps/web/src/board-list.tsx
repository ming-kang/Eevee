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
import { useMemo, useRef, useState } from "react";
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
  stepTicket,
  togglePin,
} from "./board-order.ts";
import { TicketStateIcon, TicketStatus } from "./board-shared.tsx";
import { useI18n } from "./i18n.tsx";
import { useReadingMemory, useViewState } from "./navigation.ts";
import { type ProjectHistoryLoader, useNow } from "./project-events.tsx";
import { shortAge } from "./project-events-core.ts";
import { failureSummary } from "./run-feedback.ts";
import { ErrorLine } from "./ui.tsx";

const AGE_TICK_MS = 30_000;

function BoardMessage({ message }: { message: BoardListMessage }) {
  const { t } = useI18n();
  if (message.kind === "worker") {
    const progress = message.progress ? `: ${message.progress}` : "";
    return (
      <span className="ticket-preview" title={message.title + progress}>
        <strong>{message.title}</strong>
        {progress}
      </span>
    );
  }
  const text =
    message.kind === "failure" && message.failure
      ? failureSummary(message.failure, t)
      : message.text || (message.kind === "services" && t("Background tasks"));
  return text ? (
    <span className="ticket-preview" title={text}>
      {text}
    </span>
  ) : null;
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
  const [boardOrder, setBoardOrder] = useState<BoardOrder>(() => loadBoardOrder(projectId));
  const [dragId, setDragId] = useState<TicketId>();
  const [dropId, setDropId] = useState<TicketId>();
  function applyOrder(next: BoardOrder) {
    setBoardOrder(next);
    saveBoardOrder(projectId, next);
  }

  const { ongoing, recent, earlier } = useMemo(
    () => boardTicketGroups(tickets, boardOrder),
    [tickets, boardOrder],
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
        <p>{t("Tell the Router what you need. Track progress and review deliveries here.")}</p>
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

  function ticketCard(ticket: Ticket, reorderable = false) {
    const { message, actions } = boardListContent(ticket, questions);
    const todos = ticketTodoProgress(ticket);
    const pinned = boardOrder.pinned.includes(ticket.id);
    return (
      <article
        className="ticket-row"
        data-status={ticket.status}
        data-kind={message.kind}
        data-dragging={(reorderable && dragId === ticket.id) || undefined}
        data-drop-target={
          (reorderable && dropId === ticket.id && dragId !== ticket.id) || undefined
        }
        key={ticket.id}
        onDragOver={
          reorderable && dragId && dragId !== ticket.id
            ? (event) => {
                event.preventDefault();
                setDropId(ticket.id);
              }
            : undefined
        }
        onDrop={
          reorderable
            ? (event) => {
                event.preventDefault();
                if (!dragId || dragId === ticket.id) return;
                const ids = ongoing.map((item) => item.id);
                const from = ids.indexOf(dragId);
                const to = ids.indexOf(ticket.id);
                if (from >= 0 && to >= 0)
                  applyOrder({
                    pinned: boardOrder.pinned,
                    order: moveTicket(ids, dragId, to),
                  });
                setDragId(undefined);
                setDropId(undefined);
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
            title={t("Drag to reorder ticket")}
            onDragStart={(event) => {
              setDragId(ticket.id);
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", ticket.id);
            }}
            onDragEnd={() => {
              setDragId(undefined);
              setDropId(undefined);
            }}
            onKeyDown={(event) => {
              if (!event.altKey || event.ctrlKey || event.metaKey) return;
              const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
              if (!step) return;
              event.preventDefault();
              const next = stepTicket(
                boardOrder,
                ongoing.map((item) => item.id),
                ticket.id,
                step,
              );
              if (next === boardOrder) return;
              applyOrder(next);
              const grip = event.currentTarget;
              requestAnimationFrame(() => grip.focus({ preventScroll: true }));
            }}
          >
            <GripVertical />
          </button>
        )}
        <button
          type="button"
          className="ticket-open"
          aria-label={ticket.title}
          aria-current={selection?.id === ticket.id}
          onClick={() => open({ id: ticket.id })}
        >
          <span className="ticket-head">
            {pinned && <Pin className="ticket-pinned-mark" aria-hidden="true" />}
            <span className="ticket-title" title={ticket.title}>
              {ticket.title}
            </span>
            <time className="ticket-age" dateTime={new Date(ticket.updatedAt).toISOString()}>
              {shortAge(ticket.updatedAt, now, locale)}
            </time>
          </span>
          <BoardMessage message={message} />
        </button>
        <div className="ticket-line">
          <span className="board-list-state">
            <TicketStateIcon status={ticket.status} />
            {message.kind === "worker" && message.phase ? (
              <span className="ticket-status" data-status={ticket.status}>
                {t(workerStatusLabel({ status: ticket.status, phase: message.phase }))}
              </span>
            ) : (
              <TicketStatus status={ticket.status} />
            )}
          </span>
          {todos.total > 0 && (
            <span className="ticket-todo-count" title={t("To-dos")}>
              <progress value={todos.completed} max={todos.total} aria-label={t("To-dos")} />
              {todos.completed}/{todos.total}
            </span>
          )}
          {message.kind === "worker" && message.more > 0 && (
            <span>
              {message.more === 1
                ? t("1 more Worker")
                : t("{count} more Workers", { count: message.more })}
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
                    onClick={() => runAction(ticket.id, item)}
                  >
                    {label}
                  </button>
                );
              })}
            </span>
          )}
        </div>
        {reorderable && (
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
            {ongoing.length > 0 && (
              <section className="board-list-section" aria-label={t("Open Tickets")}>
                <h2 className="board-list-heading">
                  {t("Open Tickets")}
                  <span className="board-group-count">{ongoing.length}</span>
                </h2>
                {ongoing.map((ticket) => ticketCard(ticket, true))}
              </section>
            )}
            {recent.length > 0 && (
              <section className="board-list-section" aria-label={t("Recent")}>
                <h2 className="board-list-heading">
                  {t("Recent")}
                  <span className="board-group-count">{recent.length}</span>
                </h2>
                {recent.map((ticket) => ticketCard(ticket))}
              </section>
            )}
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
                    {earlier.map((ticket) => ticketCard(ticket))}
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
