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
