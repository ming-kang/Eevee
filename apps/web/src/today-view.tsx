import type {
  EditTodayRequest,
  TicketSummary,
  TodayNode,
  TodayPage,
  TodaySummary,
  TodayTodoState,
} from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import {
  ArrowLeft,
  ArrowUp,
  CalendarArrowUp,
  ChevronRight,
  Focus,
  List,
  ListTodo,
  Pencil,
  Plus,
  Quote,
  Trash2,
} from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { TicketStatus } from "./board-shared.tsx";
import { createCompositionGuard } from "./composition-guard.ts";
import { useI18n } from "./i18n.tsx";
import {
  earlierTodayDates,
  formatDay,
  indentPlacement,
  linkedTodayTicket,
  localTodayDate,
  nextTodayTodo,
  outdentPlacement,
  todayMentions,
  todayPath,
  todayRows,
  todaySubtreeRows,
  todayTextConflict,
} from "./today-tree.ts";
import { Empty, ErrorLine } from "./ui.tsx";

const EARLIER_DAYS_STEP = 7;

function TodayTicketLink({
  ticket,
  openTicket,
}: {
  ticket: TicketSummary;
  openTicket?: (ticketId: string) => void;
}) {
  return (
    <button
      type="button"
      className="today-mention"
      title={ticket.title}
      disabled={!openTicket}
      onClick={() => openTicket?.(ticket.id)}
    >
      <span className="truncate">{ticket.title}</span>
      <TicketStatus status={ticket.status} />
    </button>
  );
}

function TodayText({
  node,
  disabled,
  save,
  linkedTicket,
  openTicket,
  quote,
  indent,
  outdent,
}: {
  node: TodayNode;
  disabled: boolean;
  save: (text: string, todo?: TodayTodoState | null) => void;
  linkedTicket?: TicketSummary;
  openTicket?: (ticketId: string) => void;
  quote?: (text: string) => void;
  indent: () => void;
  outdent: () => void;
}) {
  const { t } = useI18n();
  const [text, setText] = useState(node.text);
  const [base, setBase] = useState(node.text);
  const [conflict, setConflict] = useState<string>();
  const [editingLink, setEditingLink] = useState(false);
  const [compositionGuard] = useState(() => createCompositionGuard());
  if (node.text !== base) {
    const outcome = todayTextConflict(base, text, node.text);
    setBase(node.text);
    if (outcome === "adopt") {
      setText(node.text);
      setConflict(undefined);
    } else if (outcome === "conflict") {
      setConflict(node.text);
    }
  }
  const showLink =
    linkedTicket !== undefined && !editingLink && text === node.text && conflict === undefined;
  const linkInput = useCallback(
    (input: HTMLInputElement | null) => {
      if (input !== null && editingLink) {
        input.focus();
        input.select();
      }
    },
    [editingLink],
  );
  const commit = () => {
    setEditingLink(false);
    if (conflict !== undefined || disabled) return;
    const next = text.trim();
    if (!next) setText(node.text);
    else if (next !== node.text) save(next);
  };
  return (
    <span className="today-text-wrap">
      <span className="today-text-line">
        {showLink && linkedTicket !== undefined ? (
          <TodayTicketLink ticket={linkedTicket} openTicket={openTicket} />
        ) : (
          <input
            ref={linkInput}
            className="today-text"
            name={`today-${node.id}`}
            aria-label={t("Note text")}
            value={text}
            readOnly={disabled}
            data-done={node.todo === "done" || undefined}
            data-conflict={conflict !== undefined || undefined}
            onChange={(event) => setText(event.target.value)}
            onBlur={commit}
            onCompositionEnd={() => compositionGuard.markCompositionEnd()}
            onKeyDown={(event) => {
              if (compositionGuard.swallowKeyDown(event.key)) {
                event.preventDefault();
                return;
              }
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (disabled) return;
              if (event.key === "Enter") {
                event.preventDefault();
                if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
                  const next = text.trim();
                  if (next && conflict === undefined) save(next, nextTodayTodo(node.todo));
                } else {
                  event.currentTarget.blur();
                }
              } else if (event.key === "Escape") {
                event.preventDefault();
                setText(node.text);
                setConflict(undefined);
                setEditingLink(false);
              } else if (
                event.key === "Tab" &&
                conflict === undefined &&
                text.trim() === node.text
              ) {
                event.preventDefault();
                if (event.shiftKey) outdent();
                else indent();
              }
            }}
          />
        )}
        {showLink && (
          <button
            type="button"
            className="icon today-line-action"
            aria-label={t("Edit note link")}
            title={t("Edit note link")}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setEditingLink(true)}
          >
            <Pencil />
          </button>
        )}
        <button
          type="button"
          className="icon today-line-action"
          aria-label={t(node.todo === undefined ? "Make to-do" : "Remove checkbox")}
          title={t(node.todo === undefined ? "Make to-do" : "Remove checkbox")}
          disabled={disabled || conflict !== undefined || text.trim() === ""}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => save(text.trim(), node.todo === undefined ? "todo" : null)}
        >
          {node.todo === undefined ? <ListTodo /> : <List />}
        </button>
        {quote && (
          <button
            type="button"
            className="icon today-line-action"
            title={t("Quote in chat")}
            aria-label={t("Quote in chat")}
            disabled={disabled || conflict !== undefined || text.trim() === ""}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => quote(text.trim())}
          >
            <Quote />
          </button>
        )}
      </span>
      {conflict !== undefined && (
        <span className="today-conflict" role="status">
          <span>{t("This line just changed elsewhere")}</span>
          <button
            type="button"
            className="transcript-action"
            onClick={() => {
              setText(conflict);
              setConflict(undefined);
            }}
          >
            {t("Use Router's version")}
          </button>
          <button
            type="button"
            className="transcript-action"
            onClick={() => {
              setConflict(undefined);
              const next = text.trim();
              if (next && next !== node.text) save(next);
            }}
          >
            {t("Keep mine")}
          </button>
        </span>
      )}
    </span>
  );
}

function TodayMentions({
  text,
  tickets,
  openTicket,
}: {
  text: string;
  tickets: readonly TicketSummary[];
  openTicket?: (ticketId: string) => void;
}) {
  const ids = todayMentions(text);
  if (!ids.length) return null;
  return (
    <span className="today-mentions">
      {ids.map((id) => {
        const ticket = tickets.find((item) => item.id === id);
        if (!ticket) return null;
        return <TodayTicketLink key={id} ticket={ticket} openTicket={openTicket} />;
      })}
    </span>
  );
}

type TodayFocus = { readonly date: string; readonly nodeId: string };

const NO_TICKETS: readonly TicketSummary[] = [];
const NO_PAGES: readonly TodaySummary[] = [];

function TodayDay({
  projectId,
  date,
  today,
  revision = 0,
  primary,
  focusId,
  setFocus,
  tickets,
  openTicket,
  quote,
}: {
  projectId: string;
  date: string;
  today: string;
  revision?: number;
  primary: boolean;
  focusId?: string;
  setFocus: (focus: TodayFocus | undefined) => void;
  tickets: readonly TicketSummary[];
  openTicket?: (ticketId: string) => void;
  quote?: (text: string) => void;
}) {
  const { t } = useI18n();
  const [reload, setReload] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => api.getTodayPage(projectId, date, signal),
    [projectId, date],
  );
  const query = useQuery(load, revision + reload, true);
  const [page, setPage] = useState<TodayPage>();
  const [draft, setDraft] = useState("");
  const [asTodo, setAsTodo] = useState(false);
  const [draftGuard] = useState(() => createCompositionGuard());
  const action = useAction();

  useEffect(() => {
    const next = query.data?.page;
    if (!next) return;
    setPage((current) =>
      !current || current.date !== next.date || next.revision >= current.revision ? next : current,
    );
  }, [query.data]);

  const shown = page?.date === date ? page : undefined;
  const focused = focusId ? shown?.nodes.find((node) => node.id === focusId) : undefined;

  useEffect(() => {
    if (focusId && shown && !focused) setFocus(undefined);
  }, [focusId, shown, focused, setFocus]);

  const edit = useCallback(
    (input: EditTodayRequest, after?: () => void) => {
      void action.run(async () => {
        try {
          const result = await api.editTodayPage(projectId, date, {
            ...input,
            ...(page ? { expectedRevision: page.revision } : {}),
          });
          if (result.page.date === date) setPage(result.page);
          else setReload((value) => value + 1);
          after?.();
        } catch (error) {
          if (error instanceof EeveeApiError && error.status === 409)
            setReload((value) => value + 1);
          throw error;
        }
      });
    },
    [action, projectId, date, page],
  );

  const placeAndEdit = (nodeId: string, placement: ReturnType<typeof indentPlacement>) => {
    if (placement) edit({ nodeId, parentId: placement.parentId, after: placement.after });
  };

  const rows = !shown
    ? []
    : focused
      ? todaySubtreeRows(shown.nodes, focused.id)
      : todayRows(shown.nodes);
  const canMove = date < today;
  const showAdd = primary || focused !== undefined;
  const path = focused && shown ? todayPath(shown.nodes, focused.id) : [];

  return (
    <section
      className="today-day"
      data-primary={primary || undefined}
      aria-label={t("Today {date}", { date })}
    >
      {focused ? (
        <nav className="today-focus" aria-label={t("Focused line")}>
          <button type="button" className="button today-back" onClick={() => setFocus(undefined)}>
            <ArrowLeft /> {date}
          </button>
          {path.slice(0, -1).map((node) => (
            <button
              type="button"
              key={node.id}
              className="today-crumb truncate"
              onClick={() => setFocus({ date, nodeId: node.id })}
            >
              {node.text}
            </button>
          ))}
          <h3 className="today-focus-title">{focused.text}</h3>
        </nav>
      ) : (
        !primary && (
          <header className="today-day-header">
            <h3>{date}</h3>
          </header>
        )
      )}
      <ErrorLine message={action.error || query.error} />
      {!shown ? (
        <Empty>{t("Loading…")}</Empty>
      ) : (
        rows.length > 0 && (
          <ul className="today-outline">
            {rows.map(({ node, depth, childCount }) => (
              <li
                key={node.id}
                className="today-row"
                style={{ paddingInlineStart: `${depth * 1.25}rem` }}
              >
                {childCount > 0 ? (
                  <button
                    type="button"
                    className="icon today-fold"
                    aria-expanded={!node.folded}
                    aria-label={t(node.folded ? "Expand" : "Collapse")}
                    title={t(node.folded ? "Expand" : "Collapse")}
                    disabled={action.busy}
                    onClick={() => edit({ nodeId: node.id, folded: !node.folded })}
                  >
                    <ChevronRight className={node.folded ? "" : "rotate-90"} />
                  </button>
                ) : node.todo === undefined ? (
                  <span className="today-bullet" aria-hidden="true" />
                ) : null}
                {node.todo !== undefined && (
                  <input
                    type="checkbox"
                    aria-label={t("Done")}
                    checked={node.todo === "done"}
                    disabled={action.busy}
                    onChange={(event) =>
                      edit({ nodeId: node.id, todo: event.target.checked ? "done" : "todo" })
                    }
                  />
                )}
                <TodayText
                  node={node}
                  disabled={action.busy}
                  save={(text, todo) =>
                    edit({ nodeId: node.id, text, ...(todo === undefined ? {} : { todo }) })
                  }
                  linkedTicket={linkedTodayTicket(node.text, tickets)}
                  openTicket={openTicket}
                  quote={quote && ((text) => quote(`${text}\nToday ${date} {${node.id}}`))}
                  indent={() => placeAndEdit(node.id, indentPlacement(shown?.nodes ?? [], node.id))}
                  outdent={() =>
                    node.parentId !== focused?.id &&
                    placeAndEdit(node.id, outdentPlacement(shown?.nodes ?? [], node.id))
                  }
                />
                {linkedTodayTicket(node.text, tickets) === undefined && (
                  <TodayMentions text={node.text} tickets={tickets} openTicket={openTicket} />
                )}
                <span className="today-actions">
                  <button
                    type="button"
                    className="icon today-action"
                    aria-label={t("Focus on this line")}
                    title={t("Focus on this line")}
                    onClick={() => setFocus({ date, nodeId: node.id })}
                  >
                    <Focus />
                  </button>
                  {canMove && (
                    <button
                      type="button"
                      className="icon today-action"
                      aria-label={t("Move to today")}
                      title={t("Move to today")}
                      disabled={action.busy}
                      onClick={() => edit({ nodeId: node.id, moveToDate: today })}
                    >
                      <CalendarArrowUp />
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon today-action today-remove"
                    aria-label={t("Remove line")}
                    title={t("Remove line")}
                    disabled={action.busy}
                    onClick={() => edit({ nodeId: node.id, remove: true, recursive: true })}
                  >
                    <Trash2 />
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )
      )}
      {showAdd && (
        <form
          className="today-add"
          onSubmit={(event) => {
            event.preventDefault();
            if (!draft.trim() || action.busy || !shown) return;
            edit(
              {
                text: draft,
                ...(asTodo ? { todo: "todo" as const } : {}),
                ...(focused ? { parentId: focused.id } : {}),
              },
              () => setDraft(""),
            );
          }}
        >
          <button
            type="button"
            className="icon today-add-icon"
            aria-label={t("Add as to-do")}
            title={t("Add as to-do")}
            aria-pressed={asTodo}
            onClick={() => setAsTodo((value) => !value)}
          >
            {asTodo ? <ListTodo /> : <Plus />}
          </button>
          <textarea
            name="todayDraft"
            aria-label={t("Add to Today")}
            placeholder={t("Add a line…")}
            rows={1}
            value={draft}
            readOnly={action.busy || !shown}
            onChange={(event) => setDraft(event.target.value)}
            onCompositionEnd={() => draftGuard.markCompositionEnd()}
            onKeyDown={(event) => {
              if (draftGuard.swallowKeyDown(event.key)) {
                event.preventDefault();
                return;
              }
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          {draft.trim() && (
            <button
              type="submit"
              className="icon primary"
              aria-label={t("Add to Today")}
              title={t("Add to Today")}
              disabled={action.busy}
            >
              <ArrowUp />
            </button>
          )}
        </form>
      )}
    </section>
  );
}

export const TodayView = memo(function TodayView({
  projectId,
  date,
  pages = NO_PAGES,
  tickets = NO_TICKETS,
  openTicket,
  openDate,
  quote,
}: {
  projectId: string;
  date: string;
  pages?: readonly TodaySummary[];
  tickets?: readonly TicketSummary[];
  openTicket?: (ticketId: string) => void;
  openDate?: (date: string) => void;
  quote?: (text: string) => void;
}) {
  const { t, locale } = useI18n();
  const [focus, setFocus] = useState<TodayFocus>();
  const [earlierShown, setEarlierShown] = useState(EARLIER_DAYS_STEP);
  const today = localTodayDate();
  const heading = formatDay(date, locale, { today, weekday: true });
  const revisionOf = (day: string) => pages.find((page) => page.date === day)?.revision;
  const earlier = focus ? [] : earlierTodayDates(pages, date);
  const dayProps = { projectId, today, setFocus, tickets, openTicket, quote };

  return (
    <section className="today-view scroll" aria-label={t("Today {date}", { date })}>
      <header className="today-header">
        <h2>
          <time dateTime={date}>{heading}</time>
        </h2>
        {openDate && (
          <span className="today-jump">
            {date !== today && (
              <button type="button" className="button" onClick={() => openDate(today)}>
                {t("Today")}
              </button>
            )}
            <input
              type="date"
              name="todayJump"
              aria-label={t("Go to date")}
              title={t("Go to date")}
              value={date}
              max="9999-12-31"
              onChange={(event) => {
                const next = event.target.value;
                if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(next) && next !== date) openDate(next);
              }}
            />
          </span>
        )}
      </header>
      {focus && focus.date !== date ? (
        <TodayDay
          key={`focus:${focus.date}`}
          {...dayProps}
          date={focus.date}
          revision={revisionOf(focus.date)}
          primary={false}
          focusId={focus.nodeId}
        />
      ) : (
        <TodayDay
          key={date}
          {...dayProps}
          date={date}
          revision={revisionOf(date)}
          primary
          focusId={focus?.nodeId}
        />
      )}
      {earlier.slice(0, earlierShown).map((day) => (
        <TodayDay key={day} {...dayProps} date={day} revision={revisionOf(day)} primary={false} />
      ))}
      {earlier.length > earlierShown && (
        <button
          type="button"
          className="button today-more"
          onClick={() => setEarlierShown((count) => count + EARLIER_DAYS_STEP)}
        >
          {t("Show earlier days")}
        </button>
      )}
    </section>
  );
});
