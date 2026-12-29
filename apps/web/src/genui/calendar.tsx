import { type KeyboardEvent, useMemo, useState } from "react";
import { useI18n } from "../i18n.tsx";
import { calendarWeeks, focusDay } from "./calendar-data.ts";
import type { GenuiProps } from "./props.ts";

export function Calendar({
  title,
  start,
  startHour,
  duration,
  selected,
  onSelect,
}: GenuiProps<"Calendar">) {
  const { locale, t } = useI18n();
  const { labels, dates, lead } = useMemo(
    () => calendarWeeks(start, duration, locale),
    [start, duration, locale],
  );
  const [focus, setFocus] = useState<string>();
  const end = dates[lead + duration];
  if (!end) return null;
  const stop = focus && focus >= start && focus <= end ? focus : (selected ?? start);
  const clock = startHour ? ` ${startHour}` : "";

  function move(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    const next = focusDay(event.key, index, duration);
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
  }

  return (
    <figure className="genui-calendar">
      <figcaption>
        <strong>{title}</strong>
        <span>
          <time dateTime={start}>
            {start}
            {clock}
          </time>{" "}
          →{" "}
          <time dateTime={end}>
            {end}
            {clock}
          </time>
        </span>
        {!onSelect && selected && (
          <span className="sr-only">
            {t("selected")} {selected}
          </span>
        )}
      </figcaption>
      <div className="genui-week" aria-hidden={!onSelect || undefined}>
        {labels.map((day) => (
          <small key={day} aria-hidden="true">
            {day}
          </small>
        ))}
        {dates.map((date, i) => {
          const index = i - lead;
          const day = date && Number(date.slice(-2));
          const number = day === 1 && date ? `${Number(date.slice(5, 7))}/1` : day;
          if (!date || index < 0 || index > duration)
            return (
              <span key={date ?? `blank-${i}`} aria-hidden="true">
                {number}
              </span>
            );
          const place = index === 0 ? "start" : index === duration ? "end" : "inside";
          const picked = selected === date;
          if (!onSelect)
            return (
              <span key={date} data-day={place} data-picked={picked || undefined}>
                <span>{number}</span>
              </span>
            );
          return (
            <button
              key={date}
              type="button"
              aria-label={date}
              aria-pressed={selected === undefined ? undefined : picked}
              data-day={place}
              data-picked={picked || undefined}
              tabIndex={date === stop ? 0 : -1}
              onFocus={() => setFocus(date)}
              onBlur={() => setFocus(undefined)}
              onKeyDown={(event) => move(event, index)}
              onClick={() => onSelect(date)}
            >
              <span>{number}</span>
            </button>
          );
        })}
      </div>
    </figure>
  );
}
