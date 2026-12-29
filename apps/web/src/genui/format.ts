import { withUnit } from "@eevee/genui";
import type { Locale } from "../i18n-core.ts";

const WIDE = /[\u2e80-\uffef]/;

export function createFormat(locale: Locale) {
  const plain = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const short = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  const detailed = new Intl.NumberFormat(locale, { maximumSignificantDigits: 12 });
  const precise = (value: number) => {
    const size = Math.abs(value);
    return size >= 1e15 || (size > 0 && size < 1e-6)
      ? Number(value.toPrecision(12)).toExponential()
      : detailed.format(value);
  };
  const number = (value: number) =>
    Math.abs(value) < 0.1 || Math.abs(value) >= 1e15 ? precise(value) : plain.format(value);
  return {
    quantity: (value: number, unit?: string) => withUnit(number(value), unit),
    reading: (value: number, unit?: string) => withUnit(precise(value), unit),
    precise,
    compact: (value: number) =>
      Math.abs(value) >= 10_000 && Math.abs(value) < 1e15 ? short.format(value) : number(value),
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
