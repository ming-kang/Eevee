import type { ProjectId } from "@eevee/protocol";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import { type KeyboardEvent, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import {
  Button,
  Dialog,
  ErrorBanner,
  IconButton,
  SegmentedControl,
  Spinner,
} from "../../ui/index.ts";
import { type Filters, localDay } from "./history.ts";
import { useLabels } from "./labels.ts";

type Props = {
  projectId: ProjectId;
  filters: Filters;
  select: (date?: string, entry?: number) => void;
};

function CalendarGrid({ projectId, filters, select }: Props) {
  const locale = useLocale();
  const t = useLabels();
  const { date, ...search } = filters;
  const today = localDay(Date.now());
  const [month, setMonth] = useState(() =>
    date && date.length >= 7 ? date.slice(0, 7) : today.slice(0, 7),
  );
  const [action, setAction] = useState<"jump" | "day">(date ? "day" : "jump");
  const { data, error, refresh } = useQuery(
    JSON.stringify([projectId, month, search]),
    true,
    (signal) => client.getRouterCalendar(projectId, { ...search, month }, signal),
  );
  const first = new Date(`${month}-01T12:00:00`);
  const count = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const available = new Map(data?.days.map((day) => [day.date, day.entryId]));
  const days = Array.from(
    { length: count },
    (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`,
  );
  const weekday = new Intl.DateTimeFormat(locale, {
    weekday: locale === "en" ? "short" : "narrow",
  });
  function move(by: number) {
    const next = new Date(first);
    next.setMonth(next.getMonth() + by);
    if (next.getFullYear() > 0 && next.getFullYear() <= 9999)
      setMonth(localDay(next.getTime()).slice(0, 7));
  }
  function onKey(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "PageUp" || event.key === "PageDown") {
      event.preventDefault();
      move((event.key === "PageUp" ? -1 : 1) * (event.shiftKey ? 12 : 1));
      return;
    }
    const target = event.target;
    if (!(target instanceof HTMLButtonElement) || !target.dataset.date) return;
    const buttons = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-date]:enabled"),
    ];
    const index = buttons.indexOf(target);
    const dir = (
      {
        ArrowLeft: -1,
        ArrowRight: 1,
        ArrowUp: -7,
        ArrowDown: 7,
        Home: -index,
        End: buttons.length - index - 1,
      } as Record<string, number>
    )[event.key];
    if (typeof dir !== "number") return;
    event.preventDefault();
    buttons[Math.max(0, Math.min(buttons.length - 1, index + dir))]?.focus();
  }
  return (
    <section className="hs-calendar" aria-label={month} onKeyDown={onKey}>
      <div className="hs-month">
        <IconButton aria-label={t.previous} onClick={() => move(-1)}>
          <ChevronLeft size={16} />
        </IconButton>
        <strong aria-live="polite">
          {first.toLocaleDateString(locale, { year: "numeric", month: "long" })}
        </strong>
        <IconButton aria-label={t.next} onClick={() => move(1)}>
          <ChevronRight size={16} />
        </IconButton>
      </div>
      {error !== undefined ? (
        <ErrorBanner error={error} onRetry={refresh} />
      ) : !data ? (
        <Spinner />
      ) : (
        <>
          <div className="hs-days">
            {Array.from({ length: 7 }, (_, i) => weekday.format(new Date(2023, 0, i + 1))).map(
              (day) => (
                <small key={day}>{day}</small>
              ),
            )}
            {days.map((day, i) => (
              <button
                type="button"
                key={day}
                aria-label={day}
                data-date={day}
                aria-current={day === today ? "date" : undefined}
                style={i === 0 ? { gridColumn: first.getDay() + 1 } : undefined}
                disabled={!available.has(day)}
                aria-pressed={date === day}
                onClick={() =>
                  action === "jump" ? select(undefined, available.get(day)) : select(day)
                }
              >
                <span>{i + 1}</span>
              </button>
            ))}
          </div>
          {!available.size ? (
            <p role="status">{t.noDates}</p>
          ) : (
            <SegmentedControl<"jump" | "day">
              label={t.calendar}
              value={action}
              options={[
                { value: "jump", label: t.jump },
                { value: "day", label: t.onlyDay },
              ]}
              onChange={setAction}
            />
          )}
          <div className="hs-month">
            {date && (
              <Button onClick={() => select()}>
                <span>{t.clearDate}</span>
              </Button>
            )}
            {!!available.size && (
              <Button variant="outline" onClick={() => select(month)}>
                <span>
                  {t.month} · {month}
                </span>
              </Button>
            )}
          </div>
        </>
      )}
    </section>
  );
}

export function Calendar(props: Props) {
  const [open, setOpen] = useState(false);
  const t = useLabels();
  const { date } = props.filters;
  return (
    <div className="hs-date">
      <Button
        aria-haspopup="dialog"
        aria-label={`${t.calendar} · ${date ?? t.dates}`}
        onClick={(e) => {
          e.currentTarget.focus({ preventScroll: true });
          setOpen(true);
        }}
      >
        <CalendarDays size={15} />
        <span>{t.calendar}</span>
      </Button>
      {open && (
        <Dialog width="sm" title={t.calendar} open onClose={() => setOpen(false)}>
          <CalendarGrid
            {...props}
            select={(date, entry) => {
              setOpen(false);
              props.select(date, entry);
            }}
          />
        </Dialog>
      )}
    </div>
  );
}
