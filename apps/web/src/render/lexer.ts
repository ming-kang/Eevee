import { parseEeveeRef } from "@eevee/protocol";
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
    const raw = source.startsWith("eevee:file/")
      ? /^eevee:file\/[^\s<>()[\]`"'，。；！？）】]+/u.exec(source)?.[0].replace(/[.,;!]+$/u, "")
      : /^(?:@t-\d+|eevee:(?:p-[a-f\d-]+\/)?(?:t-\d+|(?:w-\d+\/)?m-\d+|w-\d+))(?![\w/-])/.exec(
          source,
        )?.[0];
    if (!raw) return;
    const href = raw.startsWith("@") ? `eevee:${raw.slice(1)}` : raw;
    if (!parseEeveeRef(href)) return;
    return { type: "link", raw, text: raw, href, tokens: [{ type: "text", raw, text: raw }] };
  },
};

const parser = new Marked({ gfm: true, extensions: [math("inline"), math("block"), mentions] });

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
