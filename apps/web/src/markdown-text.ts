const CODE_BLOCK = /```[\s\S]*?(?:```|$)/g;
const LINK = /!?\[([^\]]*)\]\([^)]*\)/g;
const LEAD_HEADING = /^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*$(?=\s*\S)/gm;
const LINE_MARKER = /^[ \t]*(?:(?:#{1,6}|>|[-*+]|\d+[.)])[ \t]+)+/gm;
const FLAT_LIST_MARKER = /(?<=[:：])[ \t]*[-*+][ \t]+/g;
const INLINE_MARKER = /\*+|~~|`/g;

/** Markdown as one line of plain text, for titles and previews. */
export function plainText(markdown: string) {
  return markdown
    .replace(CODE_BLOCK, " ")
    .replace(LINK, "$1")
    .replace(LEAD_HEADING, (_, title: string) => (/\p{P}$/u.test(title) ? title : `${title}:`))
    .replace(LINE_MARKER, "")
    .replace(FLAT_LIST_MARKER, " ")
    .replace(INLINE_MARKER, "")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
