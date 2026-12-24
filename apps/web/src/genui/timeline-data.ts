import type { GenuiProps } from "./props.ts";

type Item = GenuiProps<"Timeline">["items"][number];
type Moment = string | number;
export type Span = {
  readonly item: Item;
  readonly start: number;
  readonly end?: number;
  /** The last moment to name: an end date covers its whole day but is written as that day. */
  readonly last: number;
};

const DAY_MS = 86_400_000;
const isDay = (value: Moment) => typeof value === "string" && !value.includes("T");
const at = (value: Moment) =>
  typeof value === "number" ? value : Date.parse(isDay(value) ? `${value}T00:00` : value);
const two = (value: number) => String(value).padStart(2, "0");

function nextDay(time: number) {
  const date = new Date(time);
  date.setDate(date.getDate() + 1);
  return date.getTime();
}

export function layTimeline(items: readonly Item[], quantity: (value: number) => string) {
  const spans = items.map((item): Span => {
    const start = at(item.start);
    if (item.end === undefined) return { item, start, last: start };
    const last = Math.max(start, at(item.end));
    return { item, start, last, end: isDay(item.end) ? nextDay(last) : last };
  });
  const from = Math.min(...spans.map(({ start }) => start));
  const to = Math.max(...spans.map(({ start, end }) => end ?? start));
  const numbers = typeof items[0]?.start === "number";
  const timed = items.some(({ start }) => typeof start === "string" && !isDay(start));
  const oneDay = timed && to - from < DAY_MS && new Date(from).getDate() === new Date(to).getDate();
  return {
    spans,
    from,
    length: to - from || 1,
    last: Math.max(...spans.map(({ last }) => last)),
    numbers,
    show(value: number) {
      if (numbers) return quantity(value);
      const date = new Date(value);
      const day = `${date.getMonth() + 1}/${date.getDate()}`;
      const time = `${two(date.getHours())}:${two(date.getMinutes())}`;
      if (oneDay) return time;
      return timed ? `${day} ${time}` : day;
    },
  };
}
