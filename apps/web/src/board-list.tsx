import type {
  ProjectId,
  QuestionId,
  RouterQuestion,
  TicketSummary as Ticket,
  TicketId,
  TicketMatch,
  TicketMutationRequest,
} from "@eevee/protocol";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleQuestionMark,
  CircleX,
  MessageCircleQuestionMark,
  MessageSquareText,
  Pin,
  PinOff,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActionMenu, type MenuAction } from "./action-menu.tsx";
import { ticketAddress } from "./address.ts";
import { api } from "./api.ts";
import type { BoardSelection } from "./board.ts";
import {
  boardPendingQuestions,
  boardTicketGroups,
  questionSubject,
  ticketZones,
} from "./board-list-core.ts";
import {
  type BoardOrder,
  loadBoardOrder,
  moveTicket,
  saveBoardOrder,
  togglePin,
} from "./board-order.ts";
import { boardPages, PAGE_SIZES, paginateSlice, paginationItems } from "./board-pager.ts";
import { ProblemError, problemText, toActionProblem } from "./error-messages.ts";
import { TICKET_DRAG } from "./file-drop.ts";
import { useI18n } from "./i18n.tsx";
import { useReadingMemory } from "./navigation.ts";
import { PlaceLink } from "./place-link.tsx";
import type { ProjectHistoryLoader } from "./project-events.tsx";
import { ariaShortcut, matchesShortcut, shortcutKeys } from "./shortcuts.ts";
import {
  isRevisionConflict,
  TicketMutationAttempts,
  ticketMutationRequest,
} from "./ticket-lifecycle.ts";
import { useTicketSearch } from "./ticket-search.ts";
import {
  highlightParts,
  localTicketMatches,
  matchSelection,
  mergeTicketHits,
} from "./ticket-search-core.ts";
import { showError, showToast } from "./toast.ts";
import { ConfirmDialog, ErrorLine } from "./ui.tsx";

function Highlighted({ text, query }: { text: string; query: string }) {
  let at = 0;
  return highlightParts(text, query).map((part) => {
    const key = at;
    at += part.text.length;
    return part.hit ? <mark key={key}>{part.text}</mark> : part.text;
  });
}

function savedPages(key: string) {
  try {
    const stored = JSON.parse(sessionStorage.getItem(key) ?? "null");
    const pages = boardPages(stored?.size);
    if (Number.isSafeInteger(stored?.open)) pages.open = stored.open;
    if (Number.isSafeInteger(stored?.closed)) pages.closed = stored.closed;
    return pages;
  } catch {
    return boardPages();
  }
}

function useBoardPages(
  projectId: ProjectId,
  open: Ticket[],
  closed: Ticket[],
  closedTotal: number,
) {
  const key = `eevee:board-pages:${projectId}`;
  const [pages, setPages] = useState(() => savedPages(key));
  const openPage = paginateSlice(open, pages.open, pages.size);
  const closedPage = paginateSlice(closed, pages.closed, pages.size, closedTotal);
  useLayoutEffect(() => {
    if (pages.open !== openPage.page || pages.closed !== closedPage.page) {
      setPages({ ...pages, open: openPage.page, closed: closedPage.page });
      return;
    }
    try {
      sessionStorage.setItem(key, JSON.stringify(pages));
    } catch {}
  }, [key, pages, openPage.page, closedPage.page]);
  return { pages, setPages, openPage, closedPage };
}

function BoardPager({
  slice: { page, pageCount, from, to },
  total,
  change,
}: {
  slice: ReturnType<typeof paginateSlice>;
  total: number;
  change: (page: number) => void;
}) {
  const { t } = useI18n();
  const footer = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const node = footer.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setCompact(entry.contentRect.width < 96 + 44 * (2 + Math.min(7, pageCount)));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [pageCount]);
  if (pageCount <= 1) return null;
  function go(next: number) {
    const section = footer.current?.closest("section");
    const container = section?.closest(".board-list-content");
    if (container && section) {
      container.scrollTop +=
        section.getBoundingClientRect().top - container.getBoundingClientRect().top;
      section.querySelector("h2")?.focus({ preventScroll: true });
    }
    change(next);
  }
  return (
    <div className="board-pager" ref={footer}>
      <span className="board-page-range">
        {from}–{to} / {total}
      </span>
      <button
        type="button"
        disabled={page === 1}
        aria-label={t("Previous page")}
        onClick={() => go(page - 1)}
      >
        <ChevronLeft aria-hidden="true" />
      </button>
      {paginationItems(page, pageCount, compact).map((item, index) =>
        item === "ellipsis" ? (
          <span className="board-page-gap" key={index < 2 ? "left" : "right"} aria-hidden="true">
            …
          </span>
        ) : (
          <button
            key={item}
            type="button"
            aria-current={item === page ? "page" : undefined}
            aria-label={t("Page {page}", { page: item })}
            onClick={() => go(item)}
          >
            {item}
          </button>
        ),
      )}
      <button
        type="button"
        disabled={page === pageCount}
        aria-label={t("Next page")}
        onClick={() => go(page + 1)}
      >
        <ChevronRight aria-hidden="true" />
      </button>
    </div>
  );
}

function ClosedHistory({
  history,
  loaded,
  slice,
}: {
  history: ProjectHistoryLoader;
  loaded: number;
  slice: ReturnType<typeof paginateSlice>;
}) {
  const { t } = useI18n();
  const first = Math.max(loaded + 1, slice.from);
  const missing = Array.from({ length: slice.to - first + 1 }, (_, offset) => first + offset);
  const inFlight = useRef(false);
  const [previous, setPrevious] = useState<number>();
  const stalled = previous !== undefined && loaded <= previous;
  const error = history.error ?? (stalled ? t("Couldn’t load older tickets.") : undefined);
  function load() {
    if (history.loading || inFlight.current) return;
    inFlight.current = true;
    setPrevious(undefined);
    void history.loadMore().finally(() => {
      inFlight.current = false;
      setPrevious(loaded);
    });
  }
  useEffect(() => {
    if (!error) load();
  });
  return (
    <>
      {missing.map((position) => (
        <div className="ticket-row board-placeholder" key={position} aria-hidden="true" />
      ))}
      {error && (
        <div className="board-load-more">
          <ErrorLine message={error} />
          <button type="button" className="button" disabled={history.loading} onClick={load}>
            {t("Retry")}
          </button>
        </div>
      )}
    </>
  );
}

const QUESTION_PREVIEW_COUNT = 3;

function BoardQuestions({
  pendingQuestions,
  tickets,
  openQuestion,
}: {
  pendingQuestions: readonly RouterQuestion[];
  tickets: ReadonlyMap<TicketId, Ticket>;
  openQuestion: (id: QuestionId) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? pendingQuestions : pendingQuestions.slice(0, QUESTION_PREVIEW_COUNT);
  const more = pendingQuestions.length - QUESTION_PREVIEW_COUNT;
  return (
    <section className="board-list-section board-questions-section" aria-label={t("Questions")}>
      <h2 className="board-list-heading">
        <MessageCircleQuestionMark aria-hidden="true" />
        {t("Questions")} <span className="board-count">{pendingQuestions.length}</span>
      </h2>
      <ul className="board-list-items">
        {visible.map((question) => {
          const title = question.ticketId && tickets.get(question.ticketId)?.title;
          return (
            <li key={question.id}>
              <button
                type="button"
                className="board-question-row"
                title={question.items[0]?.question}
                onClick={() => openQuestion(question.id)}
              >
                <span className="board-question-subject">{questionSubject(question)}</span>
                {title && (
                  <span className="board-question-source" title={title}>
                    {title}
                  </span>
                )}
                <ChevronRight aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
      {more > 0 && (
        <button
          type="button"
          className="board-questions-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? t("Collapse") : t("{count} more", { count: more })}
          {expanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
        </button>
      )}
    </section>
  );
}

function useTicketActions(
  projectId: ProjectId,
  pendingByTicket: ReadonlyMap<TicketId, RouterQuestion[]>,
) {
  const { t } = useI18n();
  const [attempts] = useState(() => new TicketMutationAttempts());
  const [closing, setClosing] = useState<{
    ticket: Ticket;
    input: TicketMutationRequest;
    hasOpenWorkers: boolean;
  }>();
  async function prepareClose(ticket: Ticket) {
    try {
      const { ticket: detail } = await api.getTicket(projectId, ticket.id);
      setClosing({
        ticket,
        input: ticketMutationRequest(detail.revision),
        hasOpenWorkers: detail.workers.some((worker) => worker.closedAt === undefined),
      });
    } catch (error) {
      showError("Close ticket", toActionProblem(error));
    }
  }
  async function reopen(ticket: Ticket) {
    const input = attempts.for(ticket.id, ticket.revision);
    try {
      await api.openTicket(projectId, ticket.id, input);
      attempts.forget(ticket.id, input.revision);
    } catch (error) {
      if (isRevisionConflict(error)) attempts.forget(ticket.id, input.revision);
      showError("Reopen", toActionProblem(error));
    }
  }
  function action(ticket: Ticket): MenuAction {
    return ticket.closedAt === undefined
      ? { label: "Close ticket", icon: <CircleX />, run: () => void prepareClose(ticket) }
      : { label: "Reopen", icon: <RotateCcw />, run: () => void reopen(ticket) };
  }
  const confirmation = closing && (
    <ConfirmDialog
      title={t("Close {name}?", { name: closing.ticket.title })}
      message={
        <>
          {t(
            "Closing stops progress only, not accepting the result; unchecked items stay. You can reopen later without starting work.",
          )}
          {closing.hasOpenWorkers && (
            <>
              <br />
              {t("Idle Workers also close with it and stay closed after reopening.")}
            </>
          )}
          {pendingByTicket.has(closing.ticket.id) && (
            <>
              <br />
              {t("Pending questions will be withdrawn.")}
            </>
          )}
        </>
      }
      confirm={t("Close")}
      onClose={() => setClosing(undefined)}
      onConfirm={async () => {
        try {
          await api.closeTicket(projectId, closing.ticket.id, closing.input);
          setClosing(undefined);
        } catch (error) {
          if (isRevisionConflict(error))
            throw new ProblemError({
              text: "Ticket changed since this dialog opened. Cancel and review the latest text, then try again.",
            });
          throw error;
        }
      }}
    />
  );
  return { action, confirmation };
}

export function BoardList({
  projectId,
  tickets,
  total,
  questions,
  ticketsHistory,
  open,
  openQuestion,
  visitDraft,
}: {
  projectId: ProjectId;
  tickets: Ticket[];
  total: number;
  questions: readonly RouterQuestion[];
  ticketsHistory?: ProjectHistoryLoader;
  open: (selection: BoardSelection) => void;
  openQuestion: (id: QuestionId) => void;
  visitDraft: () => void;
}) {
  const { t } = useI18n();
  const boardId = useId();
  const { pendingQuestions, pendingByTicket } = useMemo(
    () => boardPendingQuestions(questions),
    [questions],
  );
  const { action, confirmation } = useTicketActions(projectId, pendingByTicket);
  const [searchPage, setSearchPage] = useState(1);
  const [query, setQuery] = useState("");
  const reader = useReadingMemory<HTMLElement>("board");
  const searchInput = useRef<HTMLInputElement>(null);
  const [boardOrder, setBoardOrder] = useState<BoardOrder>(() => loadBoardOrder(projectId));
  const [dragId, setDragId] = useState<TicketId>();
  const [dropId, setDropId] = useState<TicketId>();
  function applyOrder(next: BoardOrder) {
    setBoardOrder(next);
    saveBoardOrder(projectId, next);
  }

  const live = useMemo(() => new Map(tickets.map((ticket) => [ticket.id, ticket])), [tickets]);
  const { open: openTickets, closed } = useMemo(
    () => boardTicketGroups(tickets, boardOrder),
    [tickets, boardOrder],
  );
  const zones = useMemo(() => ticketZones(openTickets, boardOrder), [openTickets, boardOrder]);
  const closedTotal = ticketsHistory?.hasMore
    ? Math.max(closed.length, total - openTickets.length)
    : closed.length;
  const { pages, setPages, openPage, closedPage } = useBoardPages(
    projectId,
    openTickets,
    closed,
    closedTotal,
  );
  const search = useTicketSearch(projectId, query);
  const filtered = useMemo(() => {
    if (!query.trim()) return undefined;
    const places = new Map(search.matches.map((match) => [match.ticketId, match]));
    const found = search.tickets.map((ticket) => {
      const match = places.get(ticket.id);
      return { ticket: live.get(ticket.id) ?? ticket, ...(match ? { match } : {}) };
    });
    return mergeTicketHits(
      localTicketMatches(tickets, query, questions),
      found,
      query,
      (item) => item.id,
    );
  }, [tickets, live, query, questions, search.tickets, search.matches]);

  const matches = filtered && paginateSlice(filtered, searchPage, pages.size);

  if (!tickets.length && !ticketsHistory?.hasMore && !pendingQuestions.length) {
    return (
      <div className="board-empty">
        <h1 className="sr-only">{t("Board")}</h1>
        <h2>{t("No tickets yet")}</h2>
        <button type="button" className="button board-empty-action" onClick={visitDraft}>
          <MessageSquareText aria-hidden="true" /> {t("Message Router")}
        </button>
      </div>
    );
  }

  function endDrag() {
    setDragId(undefined);
    setDropId(undefined);
  }

  function menuGroups(ticket: Ticket, zone?: readonly TicketId[]): MenuAction[][] {
    if (!zone) return [[action(ticket)]];
    const pinned = boardOrder.pinned.includes(ticket.id);
    const actions: MenuAction[] = [
      {
        label: pinned ? "Unpin ticket" : "Pin ticket",
        icon: pinned ? <PinOff /> : <Pin />,
        run: () => applyOrder({ ...boardOrder, pinned: togglePin(boardOrder.pinned, ticket.id) }),
      },
    ];
    if (zone.length > 1) {
      const position = zone.indexOf(ticket.id);
      const move = (to: number) => applyOrder(moveTicket(boardOrder, zone, ticket.id, to));
      actions.push(
        {
          label: "Move up",
          icon: <ArrowUp />,
          disabled: position <= 0,
          run: () => move(position - 1),
        },
        {
          label: "Move down",
          icon: <ArrowDown />,
          disabled: position >= zone.length - 1,
          run: () => move(position + 1),
        },
      );
    }
    return [actions, [action(ticket)]];
  }

  function resetOrder() {
    const previous = boardOrder;
    applyOrder({ order: [], pinned: [] });
    showToast("Ticket order reset", undefined, {
      action: { label: "Undo", run: () => applyOrder(previous) },
    });
  }

  function ticketCard(ticket: Ticket, match?: TicketMatch) {
    const pinned = boardOrder.pinned.includes(ticket.id);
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
    const destination: BoardSelection = match ? matchSelection(match) : { id: ticket.id };
    const isClosed = ticket.closedAt !== undefined;
    const runningWorkerCount = isClosed ? 0 : (ticket.runningWorkerCount ?? 0);
    const runDescId = runningWorkerCount > 0 ? `${boardId}-${ticket.id}-running` : undefined;
    const pending = isClosed ? undefined : pendingByTicket.get(ticket.id);
    const firstPending = pending?.[0];
    const pendingLabel = pending
      ? t("{count} pending questions", { count: pending.length })
      : undefined;
    return (
      <article
        className="ticket-row"
        data-closed={isClosed || undefined}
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
        <PlaceLink
          className="ticket-open"
          href={ticketAddress(projectId, destination)}
          title={
            reorderable
              ? `${ticket.title}\n${t("Drag to reorder ticket")} · ${shortcutKeys("moveTicket")}`
              : ticket.title
          }
          aria-label={ticket.title}
          aria-describedby={runDescId}
          aria-keyshortcuts={reorderable ? ariaShortcut("moveTicket") : undefined}
          open={() => open(destination)}
          draggable
          onDragStart={(event) => {
            if (reorderable) setDragId(ticket.id);
            event.dataTransfer.clearData();
            event.dataTransfer.effectAllowed = reorderable ? "copyMove" : "copy";
            event.dataTransfer.setData("text/plain", ticket.id);
            event.dataTransfer.setData(TICKET_DRAG, ticket.id);
          }}
          onDragEnd={endDrag}
          onKeyDownCapture={(event) => {
            if (!reorderable || !matchesShortcut(event, "moveTicket")) return;
            event.preventDefault();
            const step = event.key === "ArrowUp" ? -1 : 1;
            const next = moveTicket(boardOrder, zone, ticket.id, position + step);
            if (next === boardOrder) return;
            applyOrder(next);
            const link = event.currentTarget;
            requestAnimationFrame(() => link.focus({ preventScroll: true }));
          }}
        >
          <span className="ticket-title">
            {filtered ? <Highlighted text={ticket.title} query={query} /> : ticket.title}
          </span>
          {filtered && match?.text && match.text !== ticket.title && (
            <span className="ticket-search-hit">
              <Highlighted text={match.text} query={query} />
            </span>
          )}
        </PlaceLink>
        <div className="ticket-tail">
          <span className="board-run-slot" aria-hidden="true">
            {runDescId && (
              <span className="board-worker-run">
                <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
                  <circle
                    cx="8"
                    cy="8"
                    r="5.4"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeDasharray="22 12"
                    strokeLinecap="round"
                  />
                </svg>
              </span>
            )}
            {runningWorkerCount > 1 && <span>{runningWorkerCount}</span>}
          </span>
          {runDescId && (
            <span className="sr-only" id={runDescId}>
              {t("{count} running Workers", { count: runningWorkerCount })}
            </span>
          )}
          <span className="board-question-slot">
            {firstPending && (
              <button
                type="button"
                className="board-question-mark"
                aria-label={pendingLabel}
                title={pendingLabel}
                onClick={() => openQuestion(firstPending.id)}
              >
                <CircleQuestionMark aria-hidden="true" />
              </button>
            )}
          </span>
          {pinned && <Pin aria-hidden="true" />}
          <span className="ticket-tools">
            <ActionMenu
              className="ticket-menu"
              label={t("Actions for {name}", { name: ticket.title })}
              groups={menuGroups(ticket, zone)}
            />
          </span>
        </div>
      </article>
    );
  }

  return (
    <div className="board-list">
      <h1 className="sr-only">{t("Board")}</h1>
      <div ref={reader} className="board-list-content scroll">
        <div className="board-list-measure">
          <div className="board-list-tools">
            <div className="board-search">
              <Search aria-hidden="true" />
              <input
                ref={searchInput}
                type="search"
                value={query}
                placeholder={t("Search tickets")}
                aria-label={t("Search tickets")}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setSearchPage(1);
                }}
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
            <select
              aria-label={t("Tickets per page")}
              title={t("Tickets per page")}
              value={pages.size}
              onChange={(event) => {
                setPages(boardPages(Number(event.target.value)));
                setSearchPage(1);
              }}
            >
              {PAGE_SIZES.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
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
          {filtered && matches ? (
            <section className="board-list-section" aria-label={t("Matching tickets")}>
              <h2 className="board-list-heading" tabIndex={-1}>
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
                {matches.items.map(({ ticket, match }) => ticketCard(ticket, match))}
              </div>
              <BoardPager slice={matches} total={filtered.length} change={setSearchPage} />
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
              {pendingQuestions.length > 0 && (
                <BoardQuestions
                  pendingQuestions={pendingQuestions}
                  tickets={live}
                  openQuestion={openQuestion}
                />
              )}
              {openTickets.length > 0 && (
                <section
                  className="board-list-section"
                  data-board-group="open"
                  aria-label={t("Open tickets")}
                >
                  <h2 className="board-list-heading" tabIndex={-1}>
                    {t("Open tickets")} <span className="board-count">{openTickets.length}</span>
                  </h2>
                  <div className="board-list-items">
                    {openPage.items.map((ticket) => ticketCard(ticket))}
                  </div>
                  <BoardPager
                    slice={openPage}
                    total={openTickets.length}
                    change={(open) => setPages({ ...pages, open })}
                  />
                </section>
              )}
              {closedTotal > 0 && (
                <section
                  className="board-list-section"
                  data-board-group="closed"
                  aria-label={t("Closed tickets")}
                >
                  <h2 className="board-list-heading" tabIndex={-1}>
                    {t("Closed tickets")} <span className="board-count">{closedTotal}</span>
                  </h2>
                  <div className="board-list-items">
                    {closedPage.items.map((ticket) => ticketCard(ticket))}
                    {ticketsHistory?.hasMore && closedPage.to > closed.length && (
                      <ClosedHistory
                        history={ticketsHistory}
                        loaded={closed.length}
                        slice={closedPage}
                      />
                    )}
                  </div>
                  <BoardPager
                    slice={closedPage}
                    total={closedTotal}
                    change={(closed) => setPages({ ...pages, closed })}
                  />
                </section>
              )}
            </>
          )}
        </div>
      </div>
      {confirmation}
    </div>
  );
}
