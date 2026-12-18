import type { NodeId, ProjectId, TicketId, TicketSummary, TodaySummary } from "@eevee/protocol";
import { BookOpen, CalendarDays, ChevronDown, Keyboard, X } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import type { BoardSelection } from "./board.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import { shortcutLabel } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { useReadingMemory } from "./navigation.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { usePickerPopover } from "./picker-popover.ts";
import type { ProjectHistoryLoader } from "./project-events.tsx";
import type { Quote } from "./quote.ts";
import { ToastHost } from "./toast.tsx";
import { TodayDay, type TodayFocus } from "./today-day.tsx";
import { createTodayNotebook } from "./today-editor.ts";
import { earlierTodayDates, formatDay } from "./today-tree.ts";
import { ErrorLine } from "./ui.tsx";

export type TodayRequest = { date?: string; capture?: boolean; nodeId?: NodeId; excerpt?: string };
const EARLIER_DAYS_STEP = 7;

function TodayShortcuts() {
  const { t } = useI18n();
  const { open, setOpen, popover, trigger, position } = usePickerPopover<HTMLDListElement>(
    "down",
    300,
    180,
    "center",
  );
  return (
    <>
      <button
        type="button"
        className="icon today-help"
        ref={trigger}
        aria-expanded={open}
        aria-label={t("Keyboard shortcuts")}
        title={t("Keyboard shortcuts")}
        onClick={() => setOpen(!open)}
      >
        <Keyboard />
      </button>
      {open && (
        <dl
          ref={popover}
          popover="manual"
          className="picker-surface picker-popover today-keys"
          style={position}
        >
          {(
            [
              ["New line", "Enter"],
              ["Line break", "Shift+Enter"],
              ["Indent", "Tab"],
              ["Outdent", "Shift+Tab"],
              ["Toggle to-do", "Mod+Enter"],
              ["Mention a ticket", "@"],
              ["Open Today", "Alt+3"],
            ] as const
          ).map(([label, key]) => (
            <div key={label}>
              <dt>{t(label)}</dt>
              <dd>
                <kbd>{shortcutLabel(key)}</kbd>
              </dd>
            </div>
          ))}
        </dl>
      )}
    </>
  );
}

function DatePicker({ date, jump }: { date: string; jump: (date: string) => void }) {
  const { t } = useI18n();
  return (
    <span className="today-calendar" title={t("Go to date")}>
      <CalendarDays />
      <input
        type="date"
        name="todayJump"
        aria-label={t("Go to date")}
        value={date}
        max="9999-12-31"
        onChange={(event) => {
          const next = event.target.value;
          if (/^\d{4}-\d{2}-\d{2}$/.test(next)) jump(next);
        }}
      />
    </span>
  );
}

function DayHeading({
  date,
  today,
  page,
  jump,
}: {
  date: string;
  today: string;
  page?: TodaySummary;
  jump: (date: string) => void;
}) {
  const { t, locale } = useI18n();
  const current = date === today;
  return (
    <header className="today-heading">
      <h2>
        <button type="button" onClick={() => jump(date)}>
          {current && <span>{t("Today")}</span>}
          <time dateTime={date}>{formatDay(date, locale, { today, weekday: true })}</time>
        </button>
      </h2>
      {page && page.openTodos > 0 && (
        <span className="today-count">
          <span className="today-count-dot" />
          {t("{count} open", { count: page.openTodos })}
        </span>
      )}
    </header>
  );
}

export default memo(function TodayView({
  projectId,
  today,
  pages,
  todayHistory,
  tickets,
  request,
  close,
  openTicket,
  quote,
}: {
  projectId: ProjectId;
  today: string;
  pages: readonly TodaySummary[];
  todayHistory?: ProjectHistoryLoader;
  tickets: readonly TicketSummary[];
  request: TodayRequest | null;
  close: () => void;
  openTicket: (selection: BoardSelection) => void;
  quote: Quote;
}) {
  const { t } = useI18n();
  const [notebook] = useState(() =>
    createTodayNotebook((date) => ({
      read: async () => (await api.getTodayPage(projectId, date)).page,
      write: async (input) => (await api.editTodayPage(projectId, date, input)).page,
    })),
  );
  useEffect(() => {
    function guard(event: BeforeUnloadEvent) {
      if (notebook.unsaved()) event.preventDefault();
    }
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [notebook]);
  const dialog = useRef<HTMLDialogElement>(null);
  const stream = useRef<HTMLDivElement>(null);
  const reader = useReadingMemory<HTMLDivElement>("today");
  const streamRef = useCallback(
    (node: HTMLDivElement | null) => {
      stream.current = node;
      reader(node);
    },
    [reader],
  );
  const lastInput = useRef<HTMLTextAreaElement>(null);
  const scrollBeforeFocus = useRef(0);
  const [selectedDate, setSelectedDate] = useState<string>();
  const [focus, setFocus] = useState<TodayFocus>();
  const [earlierShown, setEarlierShown] = useState(EARLIER_DAYS_STEP);
  const [scrolled, setScrolled] = useState(false);
  const [capture, setCapture] = useState(false);
  const date = selectedDate ?? today;
  const earlier = earlierTodayDates(pages, date);
  const dates = [date, ...earlier.slice(0, earlierShown)];
  if (focus && !dates.includes(focus.date)) dates.push(focus.date);

  const jump = useCallback(
    (next: string) => {
      setSelectedDate(next === today ? undefined : next);
      setEarlierShown(EARLIER_DAYS_STEP);
      setFocus(undefined);
      if (stream.current) stream.current.scrollTop = 0;
      lastInput.current = null;
    },
    [today],
  );
  const zoom = useCallback(
    (next?: TodayFocus) => {
      const view = stream.current;
      if (next && !focus) scrollBeforeFocus.current = view?.scrollTop ?? 0;
      setFocus(next);
      if (view) view.scrollTop = 0;
      if (!next)
        requestAnimationFrame(() => {
          if (view) view.scrollTop = scrollBeforeFocus.current;
        });
    },
    [focus],
  );
  const dismiss = useCallback(() => {
    dialog.current?.close();
    close();
  }, [close]);
  useEscapeLayer(!!request, () => {
    const input = document.activeElement;
    if (input instanceof HTMLTextAreaElement && input.value) input.blur();
    else if (focus) zoom();
    else dismiss();
  });
  useLayoutEffect(() => {
    const panel = dialog.current;
    if (!request) {
      panel?.close();
      return;
    }
    if (!panel) return;
    panel.showModal();
    panel.focus({ preventScroll: true });
    setCapture(!!request.capture);
    if (request.date) {
      jump(request.date);
      if (request.nodeId) setFocus({ date: request.date, nodeId: request.nodeId });
    } else if (lastInput.current?.isConnected && matchMedia("(hover: hover)").matches) {
      lastInput.current.focus({ preventScroll: true });
    }
  }, [request, jump]);
  const visitTicket = useCallback(
    (id: TicketId) => {
      dismiss();
      openTicket({ kind: "ticket", id });
    },
    [dismiss, openTicket],
  );
  return (
    <dialog
      ref={dialog}
      className="modal today-view"
      closedby="any"
      aria-label={t("Today")}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      onFocusCapture={(event) => {
        if (event.target instanceof HTMLTextAreaElement) {
          lastInput.current = event.target;
          setCapture(false);
        }
      }}
    >
      <header className="today-toolbar">
        <h1>
          <BookOpen />
          {t("Daily notes")}
        </h1>
        {(focus || date !== today || scrolled) && (
          <button type="button" className="today-return" onClick={() => jump(today)}>
            {t("Back to today")}
          </button>
        )}
        <DatePicker date={focus?.date ?? date} jump={jump} />
        <TodayShortcuts />
        <button
          type="button"
          className="icon today-close"
          title={t("Close")}
          aria-label={t("Close")}
          onClick={dismiss}
        >
          <X />
        </button>
      </header>
      <div
        className="today-stream scroll"
        ref={streamRef}
        onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 64)}
      >
        <div className="today-paper">
          {dates.map((day, index) => {
            const summary = pages.find((page) => page.date === day);
            return (
              <section
                key={day}
                className="today-day"
                data-date={day}
                hidden={focus !== undefined && day !== focus.date}
                data-primary={focus ? focus.date === day : index === 0}
                aria-label={t("Today {date}", { date: day })}
              >
                {!focus && <DayHeading date={day} today={today} page={summary} jump={jump} />}
                <PanelBoundary resetKeys={[projectId, day, focus?.nodeId]}>
                  <TodayDay
                    notebook={notebook}
                    projectId={projectId}
                    date={day}
                    today={today}
                    revision={summary?.revision ?? 0}
                    open={!!request}
                    capture={capture && !!request && index === 0}
                    focusId={focus?.date === day ? focus.nodeId : undefined}
                    excerpt={
                      request?.nodeId === focus?.nodeId && day === focus?.date
                        ? request?.excerpt
                        : undefined
                    }
                    zoom={zoom}
                    tickets={tickets}
                    openTicket={visitTicket}
                    quote={quote}
                  />
                </PanelBoundary>
              </section>
            );
          })}
          {!focus && (earlier.length > earlierShown || todayHistory?.hasMore) && (
            <>
              <ErrorLine message={todayHistory?.error} />
              <button
                type="button"
                className="today-more"
                disabled={todayHistory?.loading}
                onClick={() => {
                  if (todayHistory?.error) {
                    void todayHistory.loadMore();
                    return;
                  }
                  const nextShown = earlierShown + EARLIER_DAYS_STEP;
                  setEarlierShown(nextShown);
                  if (
                    earlier.length < nextShown &&
                    todayHistory?.hasMore &&
                    !todayHistory.loading
                  ) {
                    void todayHistory.loadMore();
                  }
                }}
              >
                <ChevronDown />
                {todayHistory?.loading
                  ? t("Loading…")
                  : todayHistory?.error
                    ? t("Retry")
                    : t("Show earlier days")}
              </button>
            </>
          )}
          <button
            type="button"
            className="today-space"
            tabIndex={-1}
            aria-label={t("New line")}
            onClick={() => {
              const last = focus?.date ?? dates.at(-1);
              stream.current
                ?.querySelector<HTMLTextAreaElement>(
                  `[data-date="${last}"] .today-row:last-child textarea`,
                )
                ?.focus();
            }}
          />
        </div>
      </div>
      <ToastHost inDialog />
    </dialog>
  );
});
