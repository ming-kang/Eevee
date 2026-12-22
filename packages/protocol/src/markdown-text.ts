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
