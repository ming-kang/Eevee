import { plainText } from "./markdown-text.ts";

export type TicketMarkdownInfo = {
  readonly title: string;
  readonly preview?: string;
  readonly todoProgress: { readonly total: number; readonly completed: number };
};

const LINE_PREFIX_CHARS = 2048;
const PARA_RAW_CODEPOINTS = 1800;

const FENCE_OPEN = /^ *(`{3,}|~{3,})/;
const FENCE_CLOSE_BACKTICK = /^ *(`{3,})[ \t]*$/;
const FENCE_CLOSE_TILDE = /^ *(~{3,})[ \t]*$/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]+(.*?))?[ \t]*$/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const LIST_ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:([ \t]+)|$)(.*)$/;
const CHECKBOX = /^\[([ xX])\](?:[ \t]|$)/;
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]]+\]:/;
const TABLE_LINE = /^ {0,3}\|/;
const HTML_LINE = /^ {0,3}<\/?[a-zA-Z][^>]*>[ \t]*$/;
const MD_LINK = /!?\[[^\]]*\]\([^)]*\)|!?\[[^\]]*\]\[[^\]]*\]/g;
const URL_OR_AUTOLINK = /<[^>\s]+>|\bhttps?:\/\/\S+/gi;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

export function clipCodePoints(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = 0;
  for (let count = 0; count < limit && end < text.length; count++) {
    const unit = text.charCodeAt(end);
    end += unit >= 0xd800 && unit <= 0xdbff && end + 1 < text.length ? 2 : 1;
  }
  return text.slice(0, end);
}

function isPureLinkText(text: string): boolean {
  const rest = text.replace(MD_LINK, "").replace(URL_OR_AUTOLINK, "");
  return !LETTER_OR_DIGIT.test(rest);
}

function cleanInline(text: string): string {
  return plainText(text).replace(/\s+/g, " ").trim();
}

function leadingColumns(line: string): number {
  let columns = 0;
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if (code === 32) columns += 1;
    else if (code === 9) columns += 4;
    else break;
  }
  return columns;
}

const sourceCache = new WeakMap<
  object,
  { readonly content: string; readonly info: TicketMarkdownInfo }
>();

export function parseTicketMarkdownWithSource(
  content: string,
  source: { readonly content: string },
): TicketMarkdownInfo {
  if (source.content !== content) return parseTicketMarkdown(content);
  const held = sourceCache.get(source);
  if (held?.content === content) return held.info;
  const info = parseTicketMarkdown(content);
  sourceCache.set(source, { content, info });
  return info;
}

export function parseTicketMarkdown(content: string): TicketMarkdownInfo {
  let fence: { char: string; size: number } | undefined;
  let inComment = false;
  const listStack: { indent: number; contentIndent: number }[] = [];
  let headingTitle = "";
  let fallbackTitle = "";
  let preview: string | undefined;
  let paraRaw: string | undefined;
  let total = 0;
  let completed = 0;

  const flushParagraph = () => {
    if (paraRaw === undefined) return;
    if (!fallbackTitle) {
      const nl = paraRaw.indexOf("\n");
      const firstLine = (nl < 0 ? paraRaw : paraRaw.slice(0, nl)).trim();
      const stripped = firstLine.replace(/^#+\s*/, "").trim();
      if (stripped && !isPureLinkText(stripped)) {
        fallbackTitle = clipCodePoints(cleanInline(stripped), 400);
      }
    }
    if (preview === undefined && !isPureLinkText(paraRaw)) {
      const text = clipCodePoints(cleanInline(paraRaw), 600);
      if (text) preview = text;
    }
    paraRaw = undefined;
  };

  const considerHeading = (raw: string) => {
    const text = raw.trim();
    if (headingTitle || !text || isPureLinkText(text)) return;
    const candidate = clipCodePoints(cleanInline(text), 400);
    if (candidate) headingTitle = candidate;
  };

  let pos = 0;
  while (pos <= content.length) {
    const next = content.indexOf("\n", pos);
    const end = next < 0 ? content.length : next;
    const rawLine = content.slice(pos, end);
    pos = next < 0 ? content.length + 1 : next + 1;
    let head = clipCodePoints(
      rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine,
      LINE_PREFIX_CHARS,
    );

    if (fence) {
      const close =
        fence.char === "`" ? FENCE_CLOSE_BACKTICK.exec(head) : FENCE_CLOSE_TILDE.exec(head);
      if (close?.[1] && close[1].length >= fence.size) fence = undefined;
      continue;
    }

    if (inComment) {
      const closeAt = head.indexOf("-->");
      if (closeAt < 0) continue;
      inComment = false;
      head = head.slice(closeAt + 3);
    }
    for (;;) {
      const openAt = head.indexOf("<!--");
      if (openAt < 0) break;
      const closeAt = head.indexOf("-->", openAt + 4);
      if (closeAt < 0) {
        head = head.slice(0, openAt);
        inComment = true;
        break;
      }
      head = head.slice(0, openAt) + head.slice(closeAt + 3);
    }

    const trimmed = head.trim();
    if (!trimmed) {
      listStack.length = 0;
      flushParagraph();
      continue;
    }

    const indent = leadingColumns(head);
    const codeThreshold = listStack.length
      ? (listStack[listStack.length - 1]?.contentIndent ?? 0) + 4
      : 4;
    const fenceMatch = indent < codeThreshold ? FENCE_OPEN.exec(head) : null;
    if (fenceMatch?.[1]) {
      flushParagraph();
      listStack.length = 0;
      fence = { char: fenceMatch[1][0] ?? "`", size: fenceMatch[1].length };
      continue;
    }

    if (trimmed.startsWith(">")) {
      flushParagraph();
      listStack.length = 0;
      continue;
    }

    const listMatch = LIST_ITEM.exec(head);
    if (listMatch) {
      if (indent >= codeThreshold) {
        flushParagraph();
        continue;
      }
      flushParagraph();
      while (listStack.length && indent <= (listStack[listStack.length - 1]?.indent ?? 0)) {
        listStack.pop();
      }
      const marker = listMatch[2] ?? "-";
      const gap = Math.min(4, Math.max(1, (listMatch[3] ?? " ").length));
      listStack.push({ indent, contentIndent: indent + marker.length + gap });
      const check = CHECKBOX.exec(listMatch[4] ?? "");
      if (check) {
        total += 1;
        if (check[1] !== " ") completed += 1;
      }
      continue;
    }

    if (indent >= codeThreshold) {
      flushParagraph();
      continue;
    }

    listStack.length = 0;

    const atx = ATX_HEADING.exec(head);
    if (atx) {
      flushParagraph();
      considerHeading(atx[1] ?? "");
      continue;
    }

    if (SETEXT_UNDERLINE.test(head)) {
      if (paraRaw !== undefined && paraRaw.length < 400 && !paraRaw.includes("\n")) {
        considerHeading(paraRaw);
        paraRaw = undefined;
      } else {
        flushParagraph();
      }
      continue;
    }

    if (
      THEMATIC_BREAK.test(head) ||
      REFERENCE_DEFINITION.test(head) ||
      TABLE_LINE.test(head) ||
      HTML_LINE.test(head) ||
      isPureLinkText(trimmed)
    ) {
      flushParagraph();
      continue;
    }

    if (paraRaw === undefined) paraRaw = head;
    else if (paraRaw.length < PARA_RAW_CODEPOINTS) {
      paraRaw = clipCodePoints(`${paraRaw}\n${head}`, PARA_RAW_CODEPOINTS);
    }
  }
  flushParagraph();

  return {
    title: clipCodePoints(headingTitle || fallbackTitle, 400),
    ...(preview === undefined ? {} : { preview }),
    todoProgress: { total, completed },
  };
}
