import { calendarDay, type ViewNode, withUnit } from "@eevee/genui";
import { useMemo, useState } from "react";
import { useLocale } from "../../i18n.ts";
import {
  calendarFocus,
  calendarGrid,
  type Moment,
  type Period,
  timelineSpans,
} from "./visual-data.ts";

type Props = { node: Exclude<ViewNode, string> };

export function Calendar({ node }: Props) {
  const locale = useLocale();
  const [focus, setFocus] = useState<string>();
  const { title, startHour, selected, onSelect } = node.props;
  const start = String(node.props.start);
  const duration = Number(node.props.duration);
  const { labels, days } = useMemo(
    () => calendarGrid(start, duration, locale),
    [start, duration, locale],
  );
  const end = calendarDay(start, duration);
  if (!end) return null;
  const active = focus && focus >= start && focus <= end ? focus : (selected ?? start);
  const hour = startHour ? ` ${startHour}` : "";
  return (
    <figure className="md-calendar">
      <figcaption>
        <strong>{String(title)}</strong>
        <span>
          {start}
          {hour} → {end}
          {hour}
        </span>
      </figcaption>
      <div className="md-week">
        {labels.map((day) => (
          <small key={day}>{day}</small>
        ))}
        {days.map(({ date, offset }) => {
          const day = date && Number(date.slice(-2));
          const number = date && day === 1 ? `${Number(date.slice(5, 7))}/1` : day;
          if (!date || offset < 0 || offset > duration)
            return (
              <span key={offset} aria-hidden="true">
                {number}
              </span>
            );
          const picked = date === selected;
          if (typeof onSelect !== "function")
            return (
              <time key={date} dateTime={date} data-picked={picked}>
                {number}
              </time>
            );
          return (
            <button
              key={date}
              type="button"
              aria-label={date}
              aria-pressed={picked}
              tabIndex={date === active ? 0 : -1}
              data-picked={picked}
              onFocus={() => setFocus(date)}
              onClick={() => onSelect(date)}
              onKeyDown={(event) => {
                if (event.altKey || event.ctrlKey || event.metaKey) return;
                const next = calendarFocus(event.key, offset, duration);
                if (next === undefined) return;
                event.preventDefault();
                event.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
              }}
            >
              {number}
            </button>
          );
        })}
      </div>
    </figure>
  );
}

export function Timeline({ node }: Props) {
  const locale = useLocale();
  const spans = timelineSpans(node.props.items as Period[]);
  const show = (value: Moment) =>
    typeof value === "number"
      ? withUnit(value.toLocaleString(locale), String(node.props.unit ?? ""))
      : value.replace("T", " ");
  function row({ item, left, width }: ReturnType<typeof timelineSpans>[number], index: number) {
    return (
      <div className="md-period" key={index}>
        <div>
          <strong>{item.label}</strong>
          <span>
            {show(item.start)}
            {item.end !== undefined && ` – ${show(item.end)}`}
          </span>
        </div>
        <div className="md-time-axis">
          <span data-tone={item.tone} style={{ left: `${left}%`, width: `${width}%` }} />
        </div>
      </div>
    );
  }
  return <div className="md-g-stack">{spans.map(row)}</div>;
}
