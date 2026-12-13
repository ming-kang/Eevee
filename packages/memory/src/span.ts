export type Span = {
  readonly start: number;
  readonly size: number;
};

export const leafSpan = (id: number): Span => ({ start: id, size: 1 });
export const endOf = (span: Span): number => span.start + span.size;
export const labelOf = (span: Span): string => `${span.start}+${span.size}`;
export const isLeftHalf = (span: Span): boolean => (span.start / span.size) % 2 === 0;
export const sameSpan = (a: Span, b: Span): boolean => a.start === b.start && a.size === b.size;

const LABEL_PATTERN = /^(0|[1-9]\d*)(?:\+([1-9]\d*))?$/;

export function spanAt(start: number, size: number): Span | undefined {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size)) return undefined;
  if (start < 0 || size < 1 || start % size !== 0) return undefined;
  if (start + size > Number.MAX_SAFE_INTEGER) return undefined;
  const big = BigInt(size);
  return (big & (big - 1n)) === 0n ? { start, size } : undefined;
}

export function parseLabel(label: string): Span | undefined {
  const match = LABEL_PATTERN.exec(label.trim());
  if (match === null) return undefined;
  return spanAt(Number(match[1]), match[2] === undefined ? 1 : Number(match[2]));
}

export const parentOf = (span: Span): Span => ({
  start: isLeftHalf(span) ? span.start : span.start - span.size,
  size: span.size * 2,
});

export function childrenOf(span: Span): readonly [Span, Span] {
  if (span.size === 1) throw new RangeError("A leaf has no children");
  const half = span.size / 2;
  return [
    { start: span.start, size: half },
    { start: span.start + half, size: half },
  ];
}

export const canMerge = (left: Span, right: Span): boolean =>
  left.size === right.size && isLeftHalf(left) && right.start === endOf(left);

export function covers(spans: readonly Span[], count: number): boolean {
  let next = 0;
  for (const span of spans) {
    if (spanAt(span.start, span.size) === undefined || span.start !== next) return false;
    next = endOf(span);
  }
  return next === count;
}

export function alignedCover(start: number, end: number): Span[] {
  const spans: Span[] = [];
  let at = start;
  while (at < end) {
    let size = 1;
    while (at % (size * 2) === 0 && at + size * 2 <= end) size *= 2;
    spans.push({ start: at, size });
    at += size;
  }
  return spans;
}
