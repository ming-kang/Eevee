import { bareWorkspaceLink, parseEeveeRef } from "@eevee/protocol";
import { Marked, type MarkedToken, type TokenizerExtension } from "marked";

export type ViewToken =
  MarkedToken | { type: "formula"; raw: string; text: string; display: boolean };

function math(level: "inline" | "block"): TokenizerExtension {
  const display = level === "block";
  const start = display ? /(?:^|\n)(?=\$\$|\\\[)/ : /\$|\\\(/;
  const expression = display
    ? /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n|$)/
    : /^(?:\$(?![\s$])((?:\\[^\n]|[^\n$\\])+?)(?<!\s)\$(?![\d$])|\\\(([^\n]+?)\\\))/;
  return {
    name: `${level}Formula`,
    level,
    start: (source) => source.search(start),
    tokenizer(source) {
      const match = expression.exec(source);
      const text = (match?.[1] ?? match?.[2])?.trim();
      if (match && text) return { type: "formula", raw: match[0], text, display };
    },
  };
}

const mentions: TokenizerExtension = {
  name: "eeveeReference",
  level: "inline",
  start: (source) => source.search(/eevee:|@t-\d/),
  tokenizer(source) {
    if (this.lexer.state.inLink || this.lexer.state.inRawBlock) return;
    const file = source.startsWith("eevee:file/");
    const raw = file
      ? bareWorkspaceLink(source)
      : /^(?:@t-\d+|eevee:(?:p-[a-f\d-]+\/)?(?:t-\d+|(?:w-\d+\/)?m-\d+|w-\d+))(?![\w/-])/.exec(
          source,
        )?.[0];
    if (!raw) return;
    const href = raw.startsWith("@") ? `eevee:${raw.slice(1)}` : raw;
    if (!file && !parseEeveeRef(href)) return;
    return { type: "link", raw, text: raw, href, tokens: [{ type: "text", raw, text: raw }] };
  },
};

const parser = new Marked({ gfm: true, extensions: [math("inline"), math("block"), mentions] });

type UserTextPart = { raw: string; href?: string };

export function userFileLinks(text: string): UserTextPart[] {
  if (!text.includes("eevee:file/") && !text.includes("](")) return [{ raw: text }];
  try {
    const parts: UserTextPart[] = [];
    let start = 0;
    let offset = 0;
    const lexer = new parser.Lexer(parser.defaults);
    for (const token of lexer.inlineTokens(text)) {
      if (!text.startsWith(token.raw, offset)) return [{ raw: text }];
      if (token.type === "link" && parseEeveeRef(token.href)?.kind === "file") {
        if (offset > start) parts.push({ raw: text.slice(start, offset) });
        parts.push({ raw: token.raw, href: token.href });
        start = offset + token.raw.length;
      }
      offset += token.raw.length;
    }
    if (start < text.length) parts.push({ raw: text.slice(start) });
    return parts;
  } catch {
    return [{ raw: text }];
  }
}

export function lexMarkdown(source: string, offsets?: Map<ViewToken, number>): ViewToken[] {
  try {
    const text = source.replace(/^\uFEFF/, "");
    const tokens = parser.lexer(text) as ViewToken[];
    if (offsets) {
      const normalized = text.replace(/\r\n?/g, "\n");
      let offset = 0;
      for (const token of tokens) {
        if (!normalized.startsWith(token.raw, offset)) break;
        if (token.type === "paragraph" || token.type === "heading") offsets.set(token, offset);
        offset += token.raw.length;
      }
    }
    return tokens;
  } catch {
    return [{ type: "text", raw: source, text: source }];
  }
}
