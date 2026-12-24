import type { Locale } from "../i18n-core.ts";

const CURRENCY = /^[$¥€£₩₹]$/;
const TIGHT = /^[%°‰×]/;
const WIDE = /[\u2e80-\uffef]/;

export const isCurrency = (unit?: string) => unit !== undefined && CURRENCY.test(unit);
export const isTight = (unit?: string) =>
  unit !== undefined && (CURRENCY.test(unit) || TIGHT.test(unit));

export function withUnit(value: string, unit?: string) {
  if (!unit) return value;
  if (CURRENCY.test(unit))
    return value.startsWith("-") ? `-${unit}${value.slice(1)}` : `${unit}${value}`;
  return TIGHT.test(unit) ? value + unit : `${value}\u00a0${unit}`;
}

export function createFormat(locale: Locale) {
  const plain = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const short = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  return {
    quantity: (value: number, unit?: string) => withUnit(plain.format(value), unit),
    compact: (value: number) => (Math.abs(value) >= 10_000 ? short : plain).format(value),
  };
}

export const textWidth = (text: string, size: number) =>
  Array.from(text).reduce((sum, char) => sum + (WIDE.test(char) ? 1 : 0.58), 0) * size;

const SEGMENT = { most: 4, labelEm: 8, padding: 20, gap: 2, track: 6 };

export function segmentsFit(
  labels: readonly string[],
  { width, size }: { readonly width: number; readonly size: number },
) {
  const needed = labels.reduce(
    (sum, label) => sum + textWidth(label, size) + SEGMENT.padding + SEGMENT.gap,
    SEGMENT.track - SEGMENT.gap,
  );
  return (
    labels.length >= 2 &&
    labels.length <= SEGMENT.most &&
    labels.every((label) => textWidth(label, 1) <= SEGMENT.labelEm) &&
    needed <= width
  );
}
