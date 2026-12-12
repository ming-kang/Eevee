const CODE_BLOCK = /```[\s\S]*?(?:```|$)/g;
const LINK = /!?\[([^\]]*)\]\([^)]*\)/g;
const LINE_MARKER = /^[ \t]*(?:(?:#{1,6}|>|[-*+]|\d+[.)])[ \t]+)+/gm;
const FLAT_LIST_MARKER = /(?<=[:：])[ \t]*[-*+][ \t]+/g;
const INLINE_MARKER = /\*+|~~|`/g;

/** Markdown as one line of plain text, for titles and previews. */
export function plainText(markdown: string) {
  return markdown
    .replace(CODE_BLOCK, " ")
    .replace(LINK, "$1")
    .replace(LINE_MARKER, "")
    .replace(FLAT_LIST_MARKER, " ")
    .replace(INLINE_MARKER, "")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
