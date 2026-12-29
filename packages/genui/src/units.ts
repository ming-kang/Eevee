const CURRENCY = /^[$¥€£₩₹]$/;
const TIGHT = /^[%°‰×]/;
const SIGN = /^[-\u2212]/;

export const isCurrency = (unit?: string) => unit !== undefined && CURRENCY.test(unit);
export const isTight = (unit?: string) =>
  unit !== undefined && (CURRENCY.test(unit) || TIGHT.test(unit));

/** What goes before a number, the number, and what goes after it. */
export function unitParts(
  value: string,
  unit?: string,
  gap = "\u00a0",
): readonly [string, string, string] {
  if (!unit) return ["", value, ""];
  if (!isCurrency(unit)) return ["", value, isTight(unit) ? unit : `${gap}${unit}`];
  const [sign = ""] = SIGN.exec(value) ?? [];
  return [`${sign}${unit}`, value.slice(sign.length), ""];
}

export const withUnit = (value: string, unit?: string, gap?: string) =>
  unitParts(value, unit, gap).join("");

export function isDurationUnit(unit: unknown): unit is "m:ss" | "mm:ss" | "h:mm:ss" | "hh:mm:ss" {
  return unit === "m:ss" || unit === "mm:ss" || unit === "h:mm:ss" || unit === "hh:mm:ss";
}

export function durationText(seconds: number, unit?: unknown) {
  const ms = Math.round(Math.abs(seconds) * 1000);
  if (!Number.isSafeInteger(ms) || (seconds !== 0 && ms === 0)) return `${seconds} s`;
  const pad = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor(ms / 60_000);
  const showHours = isDurationUnit(unit) ? unit.startsWith("h") : hours > 0;
  const head = showHours
    ? `${unit === "hh:mm:ss" ? pad(hours) : hours}:${pad(minutes % 60)}`
    : unit === "mm:ss"
      ? pad(minutes)
      : minutes;
  const tail =
    ms % 1000 === 0
      ? ""
      : `.${String(ms % 1000)
          .padStart(3, "0")
          .replace(/0+$/, "")}`;
  return `${seconds < 0 ? "-" : ""}${head}:${pad(Math.floor(ms / 1000) % 60)}${tail}`;
}
