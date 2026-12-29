import { calendarDay } from "@eevee/genui";
import { diffArrays } from "diff";

export type Moment = number | string;
export type Period = { label: string; start: Moment; end?: Moment; tone?: string };

export function calendarGrid(start: string, duration: number, locale: string) {
  const date = new Date(`${start}T00:00:00Z`);
  const lead = (date.getUTCDay() + (locale === "zh-CN" ? 6 : 7)) % 7;
  const formatter = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  const labels = Array.from({ length: 7 }, (_, i) =>
    formatter.format(date.getTime() + (i - lead) * 86_400_000),
  );
  const count = Math.ceil((lead + duration + 1) / 7) * 7;
  const days = Array.from({ length: count }, (_, i) => ({
    date: calendarDay(start, i - lead),
    offset: i - lead,
  }));
  return { labels, days };
}

export function calendarFocus(key: string, offset: number, duration: number) {
  switch (key) {
    case "Home":
      return 0;
    case "End":
      return duration;
    case "ArrowUp":
      return Math.max(0, offset - 7);
    case "ArrowDown":
      return Math.min(duration, offset + 7);
    case "ArrowLeft":
      return Math.max(0, offset - 1);
    case "ArrowRight":
      return Math.min(duration, offset + 1);
  }
}

function moment(value: Moment, end: boolean) {
  if (typeof value === "number") return value;
  if (value.includes("T")) return Date.parse(value);
  const date = new Date(`${value}T00:00`);
  if (end) date.setDate(date.getDate() + 1);
  return date.getTime();
}

export function timelineSpans(items: Period[]) {
  const spans = items
    .map((item) => {
      const from = moment(item.start, false);
      const to = item.end === undefined ? from : Math.max(from, moment(item.end, true));
      return { item, from, to };
    })
    .filter((span) => Number.isFinite(span.from) && Number.isFinite(span.to));
  const start = Math.min(...spans.map((span) => span.from));
  const length = Math.max(...spans.map((span) => span.to)) - start || 1;
  return spans.map(({ item, from, to }) => ({
    item,
    left: 100 * ((from - start) / length),
    width: 100 * ((to - from) / length),
  }));
}

export function textChanges(before: string, after: string, locale: string) {
  const segmenter = new Intl.Segmenter(locale, { granularity: "word" });
  const words = (text: string) => Array.from(segmenter.segment(text), (s) => s.segment);
  const pieces = diffArrays(words(before), words(after), { maxEditLength: 128 });
  if (!pieces)
    return [
      { kind: "removed", text: before },
      { kind: "added", text: after },
    ];
  return pieces.map(({ added, removed, value }) => ({
    kind: added ? "added" : removed ? "removed" : "same",
    text: value.join(""),
  }));
}
