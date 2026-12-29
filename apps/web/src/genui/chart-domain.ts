import type { RowKey } from "@eevee/genui";

export type Domain = {
  line: boolean;
  labels: readonly string[];
  values?: readonly number[];
  context?: string;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME =
  /^(?:(\d{4}-\d{2}-\d{2})T)?((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?)(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/;

function moment(label: string) {
  const match = TIME.exec(label);
  const day = match ? match[1] : DAY.test(label) ? label : undefined;
  const time = match?.[2];
  const zone = match?.[3];
  if (!day && (!time || zone)) return;
  // Equal offsets cancel out. Measure wall-clock distances without the browser's DST rules.
  const date = new Date(`${day ?? "2000-01-01"}T${time ?? "00:00"}Z`);
  if (!Number.isFinite(date.getTime()) || (day && !date.toISOString().startsWith(day))) return;
  return { day, time, zone, value: date.getTime() };
}

function ordered(values: readonly number[]) {
  const direction = Math.sign((values.at(-1) ?? 0) - (values[0] ?? 0));
  return (
    direction !== 0 && values.every((v, i) => !i || (v - (values[i - 1] ?? v)) * direction > 0)
  );
}

export function chartDomain(type: string, keys: readonly (RowKey | undefined)[]): Domain {
  const line = type === "line";
  const categories = { line, labels: keys.map((key) => String(key ?? "")) };
  if (!line || keys.length < 2) return categories;
  if (keys.every((key) => typeof key === "number"))
    return ordered(keys) ? { ...categories, values: keys } : categories;
  if (!keys.every((key) => typeof key === "string")) return categories;

  const dates = keys.map(moment);
  const first = dates[0];
  if (
    !first ||
    !dates.every(
      (d) => d && !!d.day === !!first.day && !!d.time === !!first.time && d.zone === first.zone,
    )
  )
    return categories;
  const values = dates.map((d) => d?.value ?? 0);
  if (!ordered(values)) return categories;
  if (!first.day) return { line, labels: keys, values };
  const year = first.day.slice(0, 4);
  const sameDay = dates.every((d) => d?.day === first.day);
  const sameYear = dates.every((d) => d?.day?.startsWith(year));
  const zone = first.zone === "Z" ? "UTC" : first.zone && `UTC${first.zone}`;
  const context = [sameDay ? first.day : sameYear ? year : "", zone].filter(Boolean).join(" ");
  const labels = dates.map((d) => {
    const day = sameDay ? "" : sameYear ? d?.day?.slice(5) : d?.day;
    return [day, d?.time].filter(Boolean).join(" ");
  });
  return { line, labels, values, context };
}
