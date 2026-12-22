import type { Token, Tokens } from "marked";
import { markdownTokens } from "./render-markdown.ts";

const SPACE = /\s/g;
export const BREAK = "\u0000";

export const searchable = (text: string) => text.replace(SPACE, " ").toLowerCase();

function inlineText(tokens: readonly Token[] = []): string {
  return tokens
    .map((token) => {
      if (token.type === "br") return BREAK;
      if (token.type === "image" || token.type === "inlineMath") return "";
      if ("tokens" in token && token.tokens) return inlineText(token.tokens);
      return "text" in token && typeof token.text === "string" ? token.text : "";
    })
    .join("");
}

function blockText(token: Token): string {
  switch (token.type) {
    case "space":
    case "hr":
    case "def":
    case "blockMath":
      return "";
    case "list":
      return (token as Tokens.List).items
        .map((item) => item.tokens.map(blockText).join(BREAK))
        .join(BREAK);
    case "blockquote":
      return (token as Tokens.Blockquote).tokens.map(blockText).join(BREAK);
    case "table": {
      const { header, rows } = token as Tokens.Table;
      return [header, ...rows]
        .flatMap((row) => row.map((cell) => inlineText(cell.tokens)))
        .join(BREAK);
    }
    default:
      return inlineText([token]);
  }
}

const texts = new Map<string, string>();
const CACHED_TEXTS = 2_000;

export function visibleText(markdown: string): string {
  let text = texts.get(markdown);
  if (text === undefined) {
    text = markdownTokens(markdown).map(blockText).join(BREAK);
    if (texts.size >= CACHED_TEXTS) texts.clear();
    texts.set(markdown, text);
  }
  return text;
}
