import {
  isStuckTicket,
  type ProjectId,
  type QuestionId,
  type RouterQuestion,
  type TicketSummary as Ticket,
  type TicketId,
  type TicketMatch,
} from "@eevee/protocol";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  ChevronDown,
  CirclePause,
  CirclePlay,
  GripVertical,
  KanbanSquare,
  Link,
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
import { type BoardSelection, idlePhase, workerStatusLabel } from "./board.ts";
import {
  type BoardListAction,
  type BoardListMessage,
  boardListActionSelection,
  boardListContent,
  boardTicketGroups,
  questionSubject,
  routerQuestions,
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
import { problemText } from "./error-messages.ts";
import { TICKET_DRAG } from "./file-drop.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey, Translate } from "./i18n-core.ts";
import { useReadingMemory, useViewState } from "./navigation.ts";
import { PlaceLink } from "./place-link.tsx";
import type { ProjectHistoryLoader } from "./project-events.tsx";
import { RelativeTime } from "./relative-time.tsx";
import { failureSummary } from "./run-feedback.ts";
import { ariaShortcut, matchesShortcut, shortcutKeys } from "./shortcuts.ts";
import { setTicketAside } from "./ticket-aside.ts";
import { isUnseenFinish } from "./ticket-reads.ts";
import { useTicketSearch } from "./ticket-search.ts";
import {
  appendMatches,
  highlightParts,
  localTicketMatches,
  matchSelection,
} from "./ticket-search-core.ts";
import { showError, showToast } from "./toast.tsx";
import { ErrorLine } from "./ui.tsx";
import { useFinishedReads } from "./use-finished-reads.ts";

function messageText(message: BoardListMessage, t: Translate): string | undefined {
  if (message.kind === "stuck" && message.failure) return failureSummary(message.failure, t);
  if (message.kind === "worker")
    return [message.title, message.progress].filter(Boolean).join(": ");
  return message.text || (message.kind === "services" ? t("Background tasks") : undefined);
}

const MATCH_LABELS = {
  requirements: "Requirements",
  todo: "To-dos",
  question: "Question",
  delivery: "Delivery",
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
  selection,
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
  selection?: BoardSelection;
  open: (selection: BoardSelection) => void;
  openQuestion: (id: QuestionId) => void;
  askAbout: (ticket: Ticket) => void;
  visitDraft: () => void;
}) {
  const { t } = useI18n();
  const [earlierOpen, setEarlierOpen] = useViewState("board:earlier", false);
  const [asideOpen, setAsideOpen] = useViewState("board:aside", false);
  const finishedReads = useFinishedReads(projectId);
  const [query, setQuery] = useViewState("board:query", "");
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
  const { attention, active, drafts, aside, recent, earlier, zones } = useMemo(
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
    total - attention.length - active.length - drafts.length - aside.length - recent.length,
  );

  if (!tickets.length && !hasMoreTickets && !asked.length) {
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
    if (item.kind === "aside") return t(item.aside ? "Set aside" : "Put back");
    return t("Answer");
  }

  function runAction(ticketId: TicketId, item: BoardListAction) {
    if (item.kind === "question") {
      openQuestion(item.id);
      return;
    }
    if (item.kind === "aside") {
      void setTicketAside(projectId, ticketId, item.aside);
      return;
    }
    const next = boardListActionSelection(ticketId, item);
    if (next) open(next);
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
        { label: "Ask Router", icon: <MessageSquareText />, run: () => askAbout(ticket) },
        {
          label: "Copy link",
          icon: <Link />,
          run: () =>
            void navigator.clipboard.writeText(webLink(ticketAddress(projectId, ticket))).then(
              () => showToast("Link copied"),
              () => showError("Copy failed"),
            ),
        },
        ...(isStuckTicket(ticket)
          ? [
              {
                label: ticket.aside ? ("Put back" as const) : ("Set aside" as const),
                icon: ticket.aside ? <CirclePlay /> : <CirclePause />,
                run: () => void setTicketAside(projectId, ticket.id, !ticket.aside),
              },
            ]
          : []),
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

  function ticketCard(ticket: Ticket, impliedStatus?: Ticket["status"], match?: TicketMatch) {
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
    const unseen = isUnseenFinish(ticket, finishedReads);
    const destination: BoardSelection = match ? matchSelection(match) : { id: ticket.id };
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
        <TicketStateIcon
          status={ticket.status}
          waitingForUser={waitingForUser}
          phase={idlePhase(ticket)}
        />
        <PlaceLink
          className="ticket-open"
          href={ticketAddress(projectId, destination)}
          title={[ticket.title, text].filter(Boolean).join("\n")}
          aria-label={ticket.title}
          aria-describedby={summaryId}
          aria-current={selection?.id === ticket.id}
          open={() => open(destination)}
        >
          <span className="ticket-title">
            {filtered ? <Highlighted text={ticket.title} query={query} /> : ticket.title}
          </span>
        </PlaceLink>
        <span className="ticket-age">
          {unseen && (
            <>
              <span className="unread-dot" aria-hidden="true" />
              <span className="sr-only">{t("Not opened yet")}</span>
            </>
          )}
          {pinned && <Pin aria-hidden="true" />}
          <RelativeTime at={ticket.updatedAt} />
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
            {match ? (
              <>
                <span className="ticket-match">
                  {t(MATCH_LABELS[match.where])}
                  {match.workerId && ` ${match.workerId}`}
                </span>{" "}
                <Highlighted text={match.text} query={query} />
              </>
            ) : (
              text
            )}
          </span>
          {(showTodos || moreWorkers > 0 || ticket.failedTasks > 0 || actions.length > 0) && (
            <div className="ticket-side">
              {showTodos && (
                <span className="ticket-todo-count" title={t("To-dos")}>
                  <progress value={todos.completed} max={todos.total} aria-label={t("To-dos")} />
                  {todos.completed}/{todos.total}
                </span>
              )}
              {moreWorkers > 0 && <span>{t("{count} more Workers", { count: moreWorkers })}</span>}
              {ticket.failedTasks > 0 && (
                <span className="ticket-failed-tasks">
                  {t("{count} background tasks failed", { count: ticket.failedTasks })}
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
                        data-quiet={item.kind === "aside" || undefined}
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
        <ActionMenu
          className="ticket-menu"
          label={t("Actions for {name}", { name: ticket.title })}
          groups={menuGroups(ticket, zone)}
        />
      </article>
    );
  }

  function ticketGroup(label: string, group: readonly Ticket[], impliedStatus?: Ticket["status"]) {
    if (!group.length) return null;
    return (
      <section
        className="board-list-section"
        aria-label={label}
        data-active={group === active || undefined}
      >
        <h2 className="board-list-heading">
          {label}
          <span className="board-group-count">{group.length}</span>
        </h2>
        {group.map((ticket) => ticketCard(ticket, impliedStatus))}
      </section>
    );
  }

  function questionCard(question: RouterQuestion) {
    const subject = questionSubject(question);
    return (
      <article className="ticket-row" key={question.id}>
        <TicketStateIcon status="draft" waitingForUser />
        <button
          type="button"
          className="ticket-open"
          title={subject}
          onClick={() => openQuestion(question.id)}
        >
          <span className="ticket-title">{subject}</span>
        </button>
        <span className="ticket-age">
          <RelativeTime at={question.createdAt} />
        </span>
        <div className="ticket-summary">
          <span className="ticket-preview">{t("The Router is waiting for your answer")}</span>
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
    <section className="board-list pane" aria-label={t("Board")}>
      <div className="inspector-tools">
        <div className="inspector-search board-search">
          <Search aria-hidden="true" />
          <input
            ref={searchInput}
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
        {filtered ? (
          <section className="board-list-section" aria-label={t("Matching tickets")}>
            <div className="board-list-heading">
              <h2>{t("Matching tickets")}</h2>
              {filtered.length > 0 && (
                <span className="board-group-count">
                  {search.more ? `${filtered.length}+` : filtered.length}
                </span>
              )}
              {search.error && (
                <div className="board-search-error">
                  <span role="alert" title={problemText(search.error, t)}>
                    {t("Couldn’t search older tickets.")}
                  </span>
                  <button type="button" className="transcript-action" onClick={search.retry}>
                    {t("Retry")}
                  </button>
                </div>
              )}
            </div>
            {filtered.map(({ ticket, match }) => ticketCard(ticket, undefined, match))}
            {search.more ? (
              <p className="board-search-note">
                {t("More tickets match. Add a word to narrow the search.")}
              </p>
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
              <section className="board-list-section" aria-label={t("Needs attention")}>
                <h2 className="board-list-heading">
                  {t("Needs attention")}
                  <span className="board-group-count">{asked.length + attention.length}</span>
                </h2>
                {asked.map(questionCard)}
                {attention.map((ticket) => ticketCard(ticket))}
              </section>
            )}
            {ticketGroup(t("In progress"), active)}
            {ticketGroup(t("Not started"), drafts, "draft")}
            {aside.length > 0 && (
              <section className="board-list-section" aria-label={t("Set aside")}>
                <button
                  type="button"
                  className="board-group"
                  aria-expanded={asideOpen}
                  onClick={() => setAsideOpen(!asideOpen)}
                >
                  {t("Set aside")}
                  <span className="board-group-count">{aside.length}</span>
                  <ChevronDown />
                </button>
                {asideOpen && aside.map((ticket) => ticketCard(ticket))}
              </section>
            )}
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
                  <span className="board-group-count">{earlierCount}</span>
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
