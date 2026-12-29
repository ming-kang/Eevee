import type { ProjectId, TreeQuery } from "@eevee/protocol";
import { CalendarDays, ChevronLeft, ChevronRight, X } from "lucide-react";
import { type KeyboardEvent, useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { api, useQuery } from "./api.ts";
import {
  calendarDays,
  calendarFailure,
  localDate,
  nextActiveDate,
  shiftMonth,
} from "./conversation-date-core.ts";
import { useI18n } from "./i18n.tsx";
import { usePickerPopover } from "./picker-popover.ts";

type DateProps = { projectId: ProjectId; date?: string };
type ConversationProps = DateProps & { onJump: (entryId: number) => void };
type HistoryProps = DateProps & {
  filter: Pick<TreeQuery, "mode" | "source" | "marked" | "query">;
  onChange: (date?: string) => void;
};

function Calendar(props: (HistoryProps | ConversationProps) & { close: () => void }) {
  const { projectId, date, close } = props;
  const { t, locale } = useI18n();
  const today = localDate(new Date());
  const [month, setMonth] = useState(() =>
    date && date.length >= 7 ? date.slice(0, 7) : today.slice(0, 7),
  );
  const [year, setYear] = useState<number>();
  const [retry, setRetry] = useState(0);
  const { mode, source, marked, query } =
    "filter" in props ? props.filter : { mode: "dialogue" as const };
  const { data: result } = useQuery(
    useCallback(
      async (signal: AbortSignal) => {
        void retry;
        try {
          return await api.getRouterCalendar(
            projectId,
            { month, mode, source, marked, query },
            signal,
          );
        } catch (cause) {
          signal.throwIfAborted();
          return { failure: calendarFailure(cause) };
        }
      },
      [projectId, month, mode, source, marked, query, retry],
    ),
  );
  const data = result && "days" in result ? result : undefined;
  const failure = result && "failure" in result ? result.failure : undefined;
  const available = new Map(data?.days.map((day) => [day.date, day.entryId]));
  const days = calendarDays(month);
  const active = days.filter((day) => available.has(day.date)).map((day) => day.date);
  const weekdays = new Intl.DateTimeFormat(locale, {
    weekday: locale === "zh-CN" ? "narrow" : "short",
  });
  const months = new Intl.DateTimeFormat(locale, { month: "short" });
  const heading = useRef<HTMLButtonElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const notice = useRef<HTMLDivElement>(null);
  const focusGrid = useRef(true);
  const showYears = year !== undefined;
  const previous = t(showYears ? "Previous year" : "Previous month");
  const next = t(showYears ? "Next year" : "Next month");

  useLayoutEffect(() => {
    if (failure && notice.current) {
      const target =
        notice.current.querySelector("button") ?? notice.current.closest<HTMLElement>("[popover]");
      target?.focus({ preventScroll: true });
      return;
    }
    if (!data || !focusGrid.current || showYears) return;
    focusGrid.current = false;
    const parent = grid.current?.closest("[popover]");
    if (document.activeElement !== parent && document.activeElement !== heading.current) return;
    const target =
      grid.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]:enabled') ??
      grid.current?.querySelector<HTMLButtonElement>("button:enabled");
    (target ?? heading.current)?.focus({ preventScroll: true });
  }, [data, failure, showYears]);

  function changePeriod(by: number) {
    if (year !== undefined) setYear(Math.min(9999, Math.max(1, year + by)));
    else setMonth(shiftMonth(month, by));
  }

  function keyDown(event: KeyboardEvent<HTMLFieldSetElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "PageUp" || event.key === "PageDown") {
      event.preventDefault();
      focusGrid.current = true;
      heading.current?.focus({ preventScroll: true });
      changePeriod((event.key === "PageUp" ? -1 : 1) * (event.shiftKey && !showYears ? 12 : 1));
      return;
    }
    if (!(event.target instanceof HTMLButtonElement) || !event.target.dataset.day) return;
    const day = nextActiveDate(active, event.target.dataset.day, event.key);
    if (!day) return;
    event.preventDefault();
    grid.current?.querySelector<HTMLButtonElement>(`[data-day="${day}"]`)?.focus();
  }

  if (failure) {
    return (
      <div className="date-notice" ref={notice}>
        <p role="alert">{t(failure.text)}</p>
        {failure.retry && (
          <button
            type="button"
            className="button"
            onClick={(event) => {
              event.currentTarget.closest<HTMLElement>("[popover]")?.focus({ preventScroll: true });
              focusGrid.current = true;
              setYear(undefined);
              setRetry((value) => value + 1);
            }}
          >
            {t("Retry")}
          </button>
        )}
      </div>
    );
  }

  return (
    <fieldset className="date-calendar" aria-label={month} onKeyDown={keyDown}>
      <div className="date-nav">
        <button
          type="button"
          aria-label={previous}
          title={previous}
          onClick={() => changePeriod(-1)}
        >
          <ChevronLeft aria-hidden="true" />
        </button>
        <button
          type="button"
          ref={heading}
          className="date-period"
          aria-expanded={showYears}
          title={t("Choose month and year")}
          onClick={() => setYear(showYears ? undefined : Number(month.slice(0, 4)))}
        >
          <span aria-live="polite">{year ?? month}</span>
        </button>
        <button type="button" aria-label={next} title={next} onClick={() => changePeriod(1)}>
          <ChevronRight aria-hidden="true" />
        </button>
      </div>
      {year !== undefined ? (
        <div className="date-months">
          {Array.from({ length: 12 }, (_, i) => {
            const value = `${String(year).padStart(4, "0")}-${String(i + 1).padStart(2, "0")}`;
            return (
              <button
                key={value}
                type="button"
                aria-label={value}
                aria-pressed={month === value}
                onClick={() => {
                  focusGrid.current = true;
                  heading.current?.focus({ preventScroll: true });
                  setYear(undefined);
                  setMonth(value);
                }}
              >
                {months.format(new Date(`${value}-01T12:00`))}
              </button>
            );
          })}
        </div>
      ) : !data ? (
        <p className="date-notice" role="status">
          {t("Loading…")}
        </p>
      ) : (
        <>
          <div className="date-days" ref={grid}>
            {Array.from({ length: 7 }, (_, i) => weekdays.format(new Date(2023, 0, 1 + i))).map(
              (label) => (
                <span key={label} aria-hidden="true">
                  {label}
                </span>
              ),
            )}
            {days.map(({ date: day, column }, i) => {
              const entry = available.get(day);
              return (
                <button
                  key={day}
                  type="button"
                  style={{ gridColumn: column }}
                  data-day={day}
                  aria-label={day}
                  aria-current={today === day ? "date" : undefined}
                  aria-pressed={date === day}
                  disabled={entry === undefined}
                  onClick={() => {
                    if (entry === undefined) return;
                    close();
                    if ("onJump" in props) props.onJump(entry);
                    else props.onChange(day);
                  }}
                >
                  {i + 1}
                </button>
              );
            })}
          </div>
          {!available.size ? (
            <p className="date-notice" role="status">
              {t("No matching entries this month.")}
            </p>
          ) : (
            "onChange" in props && (
              <button
                type="button"
                className="date-month-filter"
                aria-pressed={date === month}
                onClick={() => {
                  close();
                  props.onChange(month);
                }}
              >
                {t("Filter by month")} · {month}
              </button>
            )
          )}
        </>
      )}
    </fieldset>
  );
}

function DatePicker(props: HistoryProps | ConversationProps) {
  const { t } = useI18n();
  const id = useId();
  const { open, setOpen, close, trigger, popover, position } = usePickerPopover(
    "down",
    296,
    180,
    "center",
  );
  const history = "onChange" in props;
  const date = history ? props.date : (props.date ?? localDate(new Date()));
  const title = t(history ? "Filter by date" : "Jump to date");
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (open) popover.current?.focus({ preventScroll: true });
    else if (wasOpen.current && document.activeElement === document.body)
      trigger.current?.focus({ preventScroll: true });
    wasOpen.current = open;
  }, [open, popover, trigger]);
  return (
    <>
      <button
        type="button"
        ref={trigger}
        className={history ? "history-date-trigger" : "conversation-date"}
        aria-label={date ? `${title} · ${date}` : title}
        title={title}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        data-active={history && date ? true : undefined}
        onClick={() => setOpen(!open)}
      >
        {history && <CalendarDays aria-hidden="true" />}
        {date && <span>{date}</span>}
      </button>
      {history && date && (
        <button
          className="icon history-date-clear"
          type="button"
          aria-label={t("Clear date filter")}
          title={t("Clear date filter")}
          onClick={() => {
            close(true);
            props.onChange();
          }}
        >
          <X aria-hidden="true" />
        </button>
      )}
      {open && (
        <div
          ref={popover}
          id={id}
          role="dialog"
          tabIndex={-1}
          popover="manual"
          className="picker-surface picker-popover conversation-calendar"
          style={position}
          aria-label={title}
        >
          <Calendar {...props} close={() => close(true)} />
        </div>
      )}
    </>
  );
}

export function ConversationDate(props: ConversationProps) {
  return <DatePicker {...props} />;
}

export function HistoryDateFilter(props: HistoryProps) {
  return (
    <div className="history-date">
      <DatePicker {...props} />
    </div>
  );
}
