const BREAKS = ["; ", "；", "。", ". ", "！", "？", "! ", "? ", "，", ", "];

function isWideCode(code: number): boolean {
  return (
    code <= 0x11ff ||
    (code >= 0x2e80 &&
      (code <= 0x9fff ||
        (code >= 0xa960 && code <= 0xa97f) ||
        (code >= 0xac00 && code <= 0xd7ff) ||
        (code >= 0xf900 && code <= 0xfaff) ||
        (code >= 0xfe30 && code <= 0xfe4f) ||
        (code >= 0xff00 && code <= 0xffef)))
  );
}

export function estimateTokens(text: string): number {
  let wide = 0;
  let narrow = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x1100) {
      narrow++;
    } else if (isWideCode(code)) {
      wide++;
    } else {
      narrow++;
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i++;
      }
    }
  }
  return wide + Math.ceil(narrow / 4);
}

export const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

export function fitTokens(text: string, limit: number): string {
  if (estimateTokens(text) <= limit) return text;
  const maxBody = Math.max(0, limit - 1);
  let wide = 0;
  let narrow = 0;
  let end = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    let step = 1;
    let nextWide = wide;
    let nextNarrow = narrow;
    if (code < 0x1100) {
      nextNarrow++;
    } else if (isWideCode(code)) {
      nextWide++;
    } else {
      nextNarrow++;
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          step = 2;
          i++;
        }
      }
    }
    if (nextWide + Math.ceil(nextNarrow / 4) > maxBody) break;
    wide = nextWide;
    narrow = nextNarrow;
    end += step;
  }
  const head = text.slice(0, end);
  let cut = -1;
  for (const mark of BREAKS) {
    const found = head.lastIndexOf(mark);
    if (found !== -1) cut = Math.max(cut, found + mark.length);
  }
  return `${(cut >= head.length / 2 ? head.slice(0, cut) : head).trimEnd()}…`;
}

export function clipMiddle(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const half = Math.max(0, Math.floor(limit / 2));
  return `${text.slice(0, half)}\n…[${text.length - 2 * half} characters omitted]…\n${half === 0 ? "" : text.slice(-half)}`;
}
