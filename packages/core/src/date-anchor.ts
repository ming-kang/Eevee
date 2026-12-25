import { section } from "@earendil-works/pi-durable";

const formatterCache = new Map<
  string,
  { readonly formatter: Intl.DateTimeFormat; readonly timeZone: string }
>();

function getDateFormatter(timeZone?: string) {
  const key = timeZone ?? "";
  let cached = formatterCache.get(key);
  if (cached === undefined) {
    const formatter = new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      ...(timeZone === undefined ? {} : { timeZone }),
    });
    cached = { formatter, timeZone: formatter.resolvedOptions().timeZone };
    if (formatterCache.size < 32) formatterCache.set(key, cached);
  }
  return cached;
}

export function localCalendarDate(now: Date = new Date(), timeZone?: string) {
  const { formatter, timeZone: resolvedTimeZone } = getDateFormatter(timeZone);
  let year = "";
  let month = "";
  let day = "";
  let weekday: string | undefined;
  for (const part of formatter.formatToParts(now)) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
    else if (part.type === "weekday") weekday = part.value;
  }
  return {
    date: `${year}-${month}-${day}`,
    weekday,
    timeZone: resolvedTimeZone,
  };
}

export function dateSection() {
  return section("date", () => {
    const { date, weekday, timeZone } = localCalendarDate();
    return `[Date: ${date}${weekday ? ` ${weekday}` : ""}, ${timeZone}]`;
  });
}
