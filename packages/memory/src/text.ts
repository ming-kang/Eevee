function isWideCode(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x11ff) ||
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xa960 && code <= 0xa97f) ||
    (code >= 0xac00 && code <= 0xd7ff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

function isHighSurrogate(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code < 0xd800 || code > 0xdbff || index + 1 >= text.length) return false;
  const next = text.charCodeAt(index + 1);
  return next >= 0xdc00 && next <= 0xdfff;
}

export function estimateTokens(text: string): number {
  let wide = 0;
  let narrow = 0;
  for (let i = 0; i < text.length; i++) {
    if (isWideCode(text.charCodeAt(i))) wide++;
    else {
      narrow++;
      if (isHighSurrogate(text, i)) i++;
    }
  }
  return wide + Math.ceil(narrow / 4);
}

export const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

export function prefixWithinTokens(text: string, limit: number, start = 0): number {
  let wide = 0;
  let narrow = 0;
  let end = start;
  while (end < text.length) {
    const step = isHighSurrogate(text, end) ? 2 : 1;
    const nextWide = wide + (isWideCode(text.charCodeAt(end)) ? 1 : 0);
    const nextNarrow = narrow + (nextWide === wide ? 1 : 0);
    if (nextWide + Math.ceil(nextNarrow / 4) > limit) break;
    wide = nextWide;
    narrow = nextNarrow;
    end += step;
  }
  return end;
}

export function fitTokens(text: string, limit: number): string {
  if (estimateTokens(text) <= limit) return text;
  return `${text.slice(0, prefixWithinTokens(text, Math.max(0, limit - 1))).trimEnd()}…`;
}
