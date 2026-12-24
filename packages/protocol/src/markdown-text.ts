const CODE_BLOCK = /```[\s\S]*?(?:```|$)/g;
const LINK = /!?\[([^\]]*)\]\((?:[^)]*\)|\S*(…)$)/g;
const CUT_LINK = /!?\[(?=[^\]]*…$)/;
const RULE = /^…?(?=[^\n-]*-)[ \t|:-]+…?$/gm;
const LEAD_HEADING = /^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*$(?=\s*\S)/gm;
const LIST_BREAK =
  /(?<=[^\s.,:;!?。，、：；！？…])[ \t]*\n\s*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/g;
const LINE_MARKER = /^(…?)[ \t]*(?:(?:#{1,6}|>|[-*+]|\d+[.)])[ \t]+)+(?:\[[ xX]\][ \t]+)?/gm;
const FLAT_LIST_MARKER = /(?<=[:：])[ \t]*[-*+][ \t]+/g;
const INLINE_MARKER = /\*+|~~|`/g;

export function plainText(markdown: string) {
  return markdown
    .replace(CODE_BLOCK, " ")
    .replace(LINK, "$1$2")
    .replace(CUT_LINK, "")
    .replace(RULE, "")
    .replace(LEAD_HEADING, (_, title: string) => (/\p{P}$/u.test(title) ? title : `${title}:`))
    .replace(LIST_BREAK, " · ")
    .replace(LINE_MARKER, "$1")
    .replace(FLAT_LIST_MARKER, " ")
    .replace(INLINE_MARKER, "")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const HTTP_URL = /https?:\/\/[^\s<>"'`“”‘’，。；：！？、]+/giu;
const TRAILING_PUNCTUATION = /[.,;:!?，。；：！？、]$/u;

function trimUrlCandidate(candidate: string): string {
  let result = candidate;
  while (TRAILING_PUNCTUATION.test(result)) result = result.slice(0, -1);
  for (const [open, close] of [
    ["(", ")"],
    ["[", "]"],
    ["{", "}"],
  ] as const) {
    const opens = result.split(open).length;
    let closes = result.split(close).length;
    while (result.endsWith(close) && closes > opens) {
      result = result.slice(0, -1);
      closes--;
    }
  }
  return result;
}

export function firstHttpUrl(source: string | undefined): string | undefined {
  if (!source) return undefined;
  for (const match of source.matchAll(HTTP_URL)) {
    const candidate = trimUrlCandidate(match[0]);
    if (
      candidate.split("").some((character) => {
        const code = character.charCodeAt(0);
        return code <= 31 || code === 127;
      })
    ) {
      continue;
    }
    try {
      const url = new URL(candidate);
      if (url.protocol === "http:" || url.protocol === "https:") return url.href;
    } catch {}
  }
  return undefined;
}
