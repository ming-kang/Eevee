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
import { type BoardSelection, idlePhase } from "./board.ts";
import {
  type BoardListAction,
  type BoardListMessage,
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
import { copyText } from "./copy-text.ts";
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
import { showToast } from "./toast.ts";
import { ErrorLine } from "./ui.tsx";
import { useFinishedReads } from "./use-finished-reads.ts";

function messageText(message: BoardListMessage, t: Translate): string | undefined {
  if (message.kind === "stuck" && message.failure) return failureSummary(message.failure, t);
  if (message.kind === "worker")
    return [message.title, message.progress].filter(Boolean).join(": ");
  if (message.kind === "reply") return [message.title, message.text].filter(Boolean).join(": ");
  return message.text;
}

const EXPLAINED_BY_ICON: ReadonlySet<Ticket["status"]> = new Set([
  "draft",
  "running",
  "blocked",
  "failed",
  "done",
]);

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
    else if (item.kind === "tasks") open({ id: ticketId, tasks: true });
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
          run: () => void copyText(webLink(ticketAddress(projectId, ticket)), "Link copied"),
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

  function ticketCard(ticket: Ticket, match?: TicketMatch) {
    const { message, actions } = boardListContent(ticket, questions);
    const todos = ticketTodoProgress(ticket);
    const showTodos = todos.total > 0 && ticket.status !== "done";
    const pinned = boardOrder.pinned.includes(ticket.id);
    const waitingForUser = message.kind === "question";
    const text = messageText(message, t);
    const phase = message.kind === "worker" ? message.phase : idlePhase(ticket);
    const statusImplied =
      waitingForUser ||
      (!phase &&
        EXPLAINED_BY_ICON.has(ticket.status) &&
        (message.kind !== "stuck" || Boolean(text)));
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
        data-attention={waitingForUser || undefined}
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
        <span className="ticket-state-slot">
          <TicketStateIcon
            status={ticket.status}
            waitingForUser={waitingForUser}
            phase={idlePhase(ticket)}
          />
        </span>
        <PlaceLink
          className="ticket-open"
          href={ticketAddress(projectId, destination)}
          title={[ticket.title, text].filter(Boolean).join("\n")}
          aria-label={ticket.title}
          aria-describedby={summaryId}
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
            <span className={statusImplied ? "sr-only" : undefined}>
              <TicketStatus
                status={ticket.status}
                waitingForUser={waitingForUser}
                phase={phase}
              />{" "}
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
                    return item.kind === "link" ? (
                      <a
                        key={item.kind}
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
                        key={item.kind}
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
        <ActionMenu
          className="ticket-menu"
          label={t("Actions for {name}", { name: ticket.title })}
          groups={menuGroups(ticket, zone)}
        />
      </article>
    );
  }

  function ticketGroup(label: string, group: readonly Ticket[]) {
    if (!group.length) return null;
    return (
      <section
        className="board-list-section"
        aria-label={label}
        data-active={group === active || undefined}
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
          <TicketStateIcon status="draft" waitingForUser />
        </span>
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
        <span className="board-list-item-actions board-question-action">
          <button
            type="button"
            className="board-list-action"
            data-primary
            onClick={() => openQuestion(question.id)}
          >
            {t("Answer")}
          </button>
        </span>
      </article>
    );
  }

  return (
    <div className="board-list">
      <div className="board-list-tools">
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
              {ticketGroup(t("In progress"), active)}
              {ticketGroup(t("Not started"), drafts)}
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
                  {asideOpen && (
                    <div className="board-list-items">
                      {aside.map((ticket) => ticketCard(ticket))}
                    </div>
                  )}
                </section>
              )}
              {ticketGroup(t("Recently finished"), recent)}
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
