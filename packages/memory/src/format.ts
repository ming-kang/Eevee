const pad = (value: number): string => String(value).padStart(2, "0");

export const formatDay = (at: number): string => {
  const date = new Date(at);
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

export const formatClock = (at: number): string => {
  const date = new Date(at);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

export const formatTime = (at: number): string => `${formatDay(at)} ${formatClock(at)}`;

export function formatRange(from: number, to: number): string {
  if (formatTime(from) === formatTime(to)) return formatTime(from);
  return formatDay(from) === formatDay(to)
    ? `${formatTime(from)}–${formatClock(to)}`
    : `${formatTime(from)}–${formatTime(to)}`;
}

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseTimeBound(value: string, edge: "since" | "until"): number | undefined {
  const day = DAY_PATTERN.exec(value.trim());
  if (day !== null) {
    const [year, month, date] = [Number(day[1]), Number(day[2]) - 1, Number(day[3])];
    const start = new Date(year, month, date);
    if (start.getFullYear() !== year || start.getMonth() !== month || start.getDate() !== date)
      return undefined;
    return edge === "since" ? start.getTime() : new Date(year, month, date + 1).getTime() - 1;
  }
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value.trim())) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}
