import type {
  ProjectId,
  QuestionId,
  RouterQuestion,
  TicketSummary as Ticket,
  TicketId,
  TicketMatch,
} from "@eevee/protocol";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  ChevronDown,
  GripVertical,
  KanbanSquare,
  Link,
  ListChecks,
  MessageSquareText,
  Pin,
  PinOff,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { ActionMenu, type MenuAction } from "./action-menu.tsx";
import { ticketAddress, webLink } from "./address.ts";
import { type BoardSelection, ticketState } from "./board.ts";
import {
  type BoardListAction,
  boardListContent,
  boardListSummaryText,
  boardListTimestamp,
  boardTicketGroups,
  questionSubject,
  routerQuestions,
} from "./board-list-core.ts";
import {
  type BoardOrder,
  loadBoardOrder,
  moveTicket,
  saveBoardOrder,
  togglePin,
} from "./board-order.ts";
import { TicketStateIcon } from "./board-shared.tsx";
import { copyText } from "./copy-text.ts";
import { problemText } from "./error-messages.ts";
import { TICKET_DRAG } from "./file-drop.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { useReadingMemory } from "./navigation.ts";
import { PlaceLink } from "./place-link.tsx";
import type { ProjectHistoryLoader } from "./project-events.tsx";
import { RelativeTime } from "./relative-time.tsx";
import { ariaShortcut, matchesShortcut, shortcutKeys } from "./shortcuts.ts";
import { isUnseenFinish, unseenFailedTasks } from "./ticket-reads.ts";
import { useTicketSearch } from "./ticket-search.ts";
import {
  appendMatches,
  highlightParts,
  localTicketMatches,
  matchSelection,
} from "./ticket-search-core.ts";
import { showToast } from "./toast.ts";
import { ErrorLine } from "./ui.tsx";
import { useTicketReads } from "./use-ticket-reads.ts";

const MATCH_LABELS = {
  content: "Ticket content",
  question: "Question",
  worker: "Worker",
} as const satisfies Record<TicketMatch["where"], LocaleKey>;

function Highlighted({ text, query }: { text: string; query: string }) {
  let at = 0;
  return highlightParts(text, query).map((part) => {
    const key = at;
    at += part.text.length;
    return part.hit ? <mark key={key}>{part.text}</mark> : part.text;
  });
}

export function BoardList({
  projectId,
  tickets,
  total,
  questions,
  ticketsHistory,
  open,
  openQuestion,
  askAbout,
  visitDraft,
}: {
  projectId: ProjectId;
  tickets: Ticket[];
  total: number;
  questions: readonly RouterQuestion[];
  ticketsHistory?: ProjectHistoryLoader;
  open: (selection: BoardSelection) => void;
  openQuestion: (id: QuestionId) => void;
  askAbout: (ticket: Ticket) => void;
  visitDraft: () => void;
}) {
  const { t } = useI18n();
  const [earlierOpen, setEarlierOpen] = useState(false);
  const ticketReads = useTicketReads(projectId);
  const [query, setQuery] = useState("");
  const reader = useReadingMemory<HTMLElement>("board");
  const searchInput = useRef<HTMLInputElement>(null);
  const rowId = useId();
  const [boardOrder, setBoardOrder] = useState<BoardOrder>(() => loadBoardOrder(projectId));
  const [dragId, setDragId] = useState<TicketId>();
  const [dropId, setDropId] = useState<TicketId>();
  function applyOrder(next: BoardOrder) {
    setBoardOrder(next);
    saveBoardOrder(projectId, next);
  }

  const asked = useMemo(() => routerQuestions(questions), [questions]);
  const { attention, active, idle, recent, earlier, zones } = useMemo(
    () => boardTicketGroups(tickets, questions, boardOrder),
    [tickets, questions, boardOrder],
  );
  const search = useTicketSearch(projectId, query);
  const filtered = useMemo(() => {
    if (!query.trim()) return undefined;
    const live = new Map(tickets.map((ticket) => [ticket.id, ticket]));
    const places = new Map(search.matches.map((match) => [match.ticketId, match]));
    const found = search.tickets.map((ticket) => ({
      ticket: live.get(ticket.id) ?? ticket,
      match: places.get(ticket.id),
    }));
    return appendMatches(
      localTicketMatches(tickets, query, questions),
      found,
      query,
      ({ ticket }) => ticket.id,
    );
  }, [tickets, query, questions, search.tickets, search.matches]);

  const hasMoreTickets = Boolean(ticketsHistory?.hasMore);
  const earlierCount = Math.max(
    earlier.length,
    total - attention.length - active.length - idle.length - recent.length,
  );

  if (!tickets.length && !hasMoreTickets && !asked.length) {
    return (
      <div className="board-empty">
        <span className="board-empty-icon" aria-hidden="true">
          <KanbanSquare />
        </span>
        <h2>{t("No tickets yet")}</h2>
        <button type="button" className="button board-empty-action" onClick={visitDraft}>
          <MessageSquareText aria-hidden="true" /> {t("Message Router")}
        </button>
      </div>
    );
  }

  const loadMoreTickets = hasMoreTickets && ticketsHistory && (
    <div className="board-load-more">
      <ErrorLine message={ticketsHistory.error} />
      <button
        type="button"
        className="button"
        disabled={ticketsHistory.loading}
        onClick={() => void ticketsHistory.loadMore()}
      >
        {ticketsHistory.loading
          ? t("Loading…")
          : ticketsHistory.error
            ? t("Retry")
            : t("Load earlier tickets")}
      </button>
    </div>
  );

  function actionLabel(item: BoardListAction): string {
    if (item.kind === "tasks") return t("Background tasks");
    if (item.kind === "link") return t("Open link");
    return t("Answer");
  }

  function runAction(ticketId: TicketId, item: BoardListAction) {
    if (item.kind === "question") openQuestion(item.id);
    else if (item.kind === "tasks") open({ id: ticketId });
  }

  function endDrag() {
    setDragId(undefined);
    setDropId(undefined);
  }

  function menuGroups(ticket: Ticket, zone: readonly TicketId[] | undefined): MenuAction[][] {
    const pinned = boardOrder.pinned.includes(ticket.id);
    const position = zone?.indexOf(ticket.id) ?? -1;
    const move = (to: number) => zone && applyOrder(moveTicket(boardOrder, zone, ticket.id, to));
    return [
      zone
        ? [
            {
              label: pinned ? "Unpin ticket" : "Pin ticket",
              icon: pinned ? <PinOff /> : <Pin />,
              run: () =>
                applyOrder({
                  order: boardOrder.order,
                  pinned: togglePin(boardOrder.pinned, ticket.id),
                }),
            },
            ...(zone.length > 1
              ? [
                  {
                    label: "Move up" as const,
                    icon: <ArrowUp />,
                    disabled: position <= 0,
                    run: () => move(position - 1),
                  },
                  {
                    label: "Move down" as const,
                    icon: <ArrowDown />,
                    disabled: position >= zone.length - 1,
                    run: () => move(position + 1),
                  },
                ]
              : []),
          ]
        : [],
      [
        { label: "Quote in chat", icon: <MessageSquareText />, run: () => askAbout(ticket) },
        {
          label: "Copy link",
          icon: <Link />,
          run: () => void copyText(webLink(ticketAddress(projectId, ticket)), "Link copied"),
        },
      ],
    ];
  }

  function resetOrder() {
    const previous = boardOrder;
    applyOrder({ order: [], pinned: [] });
    showToast("Ticket order reset", undefined, {
      action: { label: "Undo", run: () => applyOrder(previous) },
    });
  }

  function ticketCard(ticket: Ticket, match?: TicketMatch) {
    const { message, actions } = boardListContent(ticket, questions);
    const todos = ticket.todoProgress;
    const closed = ticket.closedAt !== undefined;
    const showTodos = todos.total > 0 && !closed;
    const pinned = boardOrder.pinned.includes(ticket.id);
    const waitingForUser = message.kind === "question";
    const summary = boardListSummaryText(message, ticket.title, t);
    const state = ticketState(ticket, waitingForUser);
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
    const unseen = isUnseenFinish(ticket, ticketReads);
    const failedTasks = unseenFailedTasks(ticket, ticketReads);
    const destination: BoardSelection = match ? matchSelection(match) : { id: ticket.id };
    return (
      <article
        className="ticket-row"
        data-attention={waitingForUser || undefined}
        data-closed={closed || undefined}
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
        <span className="ticket-state-slot">
          <TicketStateIcon state={state} spoken />
        </span>
        <PlaceLink
          className="ticket-open"
          href={ticketAddress(projectId, destination)}
          title={summary ? `${ticket.title}\n${summary}` : ticket.title}
          aria-label={ticket.title}
          aria-describedby={match || summary ? summaryId : undefined}
          open={() => open(destination)}
        >
          <span className="ticket-title">
            {filtered ? <Highlighted text={ticket.title} query={query} /> : ticket.title}
          </span>
        </PlaceLink>
        <div className="ticket-tail">
          <span className="ticket-age">
            {unseen && (
              <>
                <span className="unread-dot" aria-hidden="true" />
                <span className="sr-only">{t("Not opened yet")}</span>
              </>
            )}
            {pinned && <Pin aria-hidden="true" />}
            <RelativeTime at={boardListTimestamp(ticket)} />
          </span>
          <span className="ticket-tools">
            {reorderable && (
              <button
                type="button"
                className="icon ticket-grip"
                draggable
                aria-label={t("Drag to reorder ticket")}
                aria-keyshortcuts={ariaShortcut("moveTicket")}
                title={`${t("Drag to reorder ticket")} · ${shortcutKeys("moveTicket")}`}
                onDragStart={(event) => {
                  setDragId(ticket.id);
                  event.dataTransfer.effectAllowed = "copyMove";
                  event.dataTransfer.setData("text/plain", ticket.id);
                  event.dataTransfer.setData(TICKET_DRAG, ticket.id);
                }}
                onDragEnd={endDrag}
                onKeyDown={(event) => {
                  if (!matchesShortcut(event, "moveTicket")) return;
                  event.preventDefault();
                  const step = event.key === "ArrowUp" ? -1 : 1;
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
            <ActionMenu
              className="ticket-menu"
              label={t("Actions for {name}", { name: ticket.title })}
              groups={menuGroups(ticket, zone)}
            />
          </span>
        </div>
        {(match || summary || showTodos || failedTasks > 0 || actions.length > 0) && (
          <div className="ticket-summary">
            {(match || summary) && (
              <span
                id={summaryId}
                className="ticket-preview"
                data-failure={!match && message.kind === "failure" ? "" : undefined}
                data-question={!match && waitingForUser ? "" : undefined}
              >
                {match ? (
                  <>
                    <span className="ticket-match">
                      {t(MATCH_LABELS[match.where])}
                      {match.workerId && ` ${match.workerId}`}
                    </span>{" "}
                    <Highlighted text={match.text} query={query} />
                  </>
                ) : (
                  summary && (filtered ? <Highlighted text={summary} query={query} /> : summary)
                )}
              </span>
            )}
            {(showTodos || failedTasks > 0 || actions.length > 0) && (
              <div className="ticket-side">
                {showTodos && (
                  <span className="ticket-todo-count" title={t("To-dos")}>
                    <progress value={todos.completed} max={todos.total} aria-label={t("To-dos")} />
                    {todos.completed}/{todos.total}
                  </span>
                )}
                {failedTasks > 0 && (
                  <span className="ticket-failed-tasks">
                    {t("{count} background tasks failed", { count: failedTasks })}
                  </span>
                )}
                {actions.length > 0 && (
                  <span className="board-list-item-actions">
                    {actions.map((item) => {
                      const label = actionLabel(item);
                      return item.kind === "link" ? (
                        <a
                          key={item.kind}
                          className="board-list-action board-list-action-icon"
                          href={item.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={label}
                          title={label}
                        >
                          <ArrowUpRight aria-hidden="true" />
                        </a>
                      ) : item.kind === "tasks" ? (
                        <button
                          key={item.kind}
                          type="button"
                          className="board-list-action board-list-action-icon"
                          aria-label={label}
                          title={label}
                          onClick={() => runAction(ticket.id, item)}
                        >
                          <ListChecks aria-hidden="true" />
                          <span className="tabular-nums">{ticket.activeTasks}</span>
                        </button>
                      ) : (
                        <button
                          key={item.kind}
                          type="button"
                          className="board-list-action"
                          data-primary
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
        )}
      </article>
    );
  }

  function ticketGroup(
    label: string,
    group: readonly Ticket[],
    options?: { active?: boolean; closed?: boolean },
  ) {
    if (!group.length) return null;
    return (
      <section
        className="board-list-section"
        aria-label={label}
        data-active={options?.active || undefined}
        data-tone={options?.closed ? "closed" : undefined}
      >
        <h2 className="board-list-heading">
          {label}
          <span className="board-count">{group.length}</span>
        </h2>
        <div className="board-list-items">{group.map((ticket) => ticketCard(ticket))}</div>
      </section>
    );
  }

  function questionCard(question: RouterQuestion) {
    const subject = questionSubject(question);
    return (
      <article className="ticket-row board-question-row" data-attention key={question.id}>
        <span className="ticket-state-slot">
          <TicketStateIcon state="question" spoken />
        </span>
        <button
          type="button"
          className="ticket-open"
          title={subject}
          onClick={() => openQuestion(question.id)}
        >
          <span className="ticket-title">{subject}</span>
        </button>
        <div className="ticket-tail">
          <span className="ticket-age">
            <RelativeTime at={question.createdAt} />
          </span>
        </div>
        <div className="ticket-summary">
          <div className="ticket-side">
            <span className="board-list-item-actions">
              <button
                type="button"
                className="board-list-action"
                data-primary
                onClick={() => openQuestion(question.id)}
              >
                {t("Answer")}
              </button>
            </span>
          </div>
        </div>
      </article>
    );
  }

  return (
    <div className="board-list">
      <div className="board-list-tools">
        <h1 className="board-list-title">{t("Board")}</h1>
        <div className="board-search">
          <Search aria-hidden="true" />
          <input
            ref={searchInput}
            type="search"
            value={query}
            placeholder={t("Search tickets")}
            aria-label={t("Search tickets")}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query && (
            <button
              type="button"
              className="board-search-clear"
              aria-label={t("Clear search")}
              title={t("Clear search")}
              onClick={() => {
                setQuery("");
                searchInput.current?.focus();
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
            onClick={resetOrder}
          >
            <RotateCcw />
          </button>
        )}
      </div>
      <div key={query} ref={reader} className="board-list-content scroll">
        <div className="board-list-measure">
          {filtered ? (
            <section className="board-list-section" aria-label={t("Matching tickets")}>
              <h2 className="board-list-heading">
                {t("Matching tickets")}
                <span className="board-count">{filtered.length}</span>
              </h2>
              {search.error && (
                <div className="board-search-error">
                  <span role="alert" title={problemText(search.error, t)}>
                    {t("Couldn’t search older tickets.")}
                  </span>
                  <button
                    type="button"
                    className="button board-search-retry"
                    onClick={search.retry}
                  >
                    {t("Retry")}
                  </button>
                </div>
              )}
              <div className="board-list-items">
                {filtered.map(({ ticket, match }) => ticketCard(ticket, match))}
              </div>
              {search.more ? (
                <p className="board-search-note">{t("More tickets match.")}</p>
              ) : (
                !filtered.length &&
                !search.error && (
                  <p className="board-search-note" data-pending={search.pending || undefined}>
                    {t(search.pending ? "Searching…" : "No matching tickets.")}
                  </p>
                )
              )}
            </section>
          ) : (
            <>
              {asked.length + attention.length > 0 && (
                <section
                  className="board-list-section"
                  data-tone="attention"
                  aria-label={t("Needs attention")}
                >
                  <h2 className="board-list-heading">
                    {t("Needs attention")}
                    <span className="board-count">{asked.length + attention.length}</span>
                  </h2>
                  <div className="board-list-items">
                    {asked.map(questionCard)}
                    {attention.map((ticket) => ticketCard(ticket))}
                  </div>
                </section>
              )}
              {ticketGroup(t("In progress"), active, { active: true })}
              {ticketGroup(t("To do"), idle)}
              {ticketGroup(t("Recently closed"), recent, { closed: true })}
              {(earlier.length > 0 || hasMoreTickets) && (
                <section
                  className="board-list-section board-list-earlier"
                  data-tone="closed"
                  aria-label={t("Earlier closed")}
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
                    {t("Earlier closed")}
                    <span className="board-group-count">{earlierCount}</span>
                    <ChevronDown />
                  </button>
                  {earlierOpen && (
                    <>
                      {earlier.length > 0 && (
                        <div className="board-list-items">
                          {earlier.map((ticket) => ticketCard(ticket))}
                        </div>
                      )}
                      {loadMoreTickets}
                    </>
                  )}
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
