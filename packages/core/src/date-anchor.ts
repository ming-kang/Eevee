export function localCalendarDate(now: Date = new Date(), timeZone?: string) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    ...(timeZone === undefined ? {} : { timeZone }),
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(now).map(({ type, value }) => [type, value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday,
    timeZone: formatter.resolvedOptions().timeZone,
  };
}
