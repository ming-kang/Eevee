import type { Token } from "marked";
import { createElement, type ReactNode } from "react";
import { lexMarkdown, type ViewToken } from "../../render/lexer.ts";

function render(tokens: Token[]): ReactNode {
  return tokens.map((token, key) => element(token as ViewToken, key));
}

function element(token: ViewToken, key: number): ReactNode {
  switch (token.type) {
    case "text":
      return token.tokens ? render(token.tokens) : token.text;
    case "escape":
    case "image":
      return token.text;
    case "formula":
    case "table":
      return token.raw;
    case "link":
      return render(token.tokens);
    case "br":
      return createElement("br", { key });
    case "paragraph":
      return createElement("p", { key }, render(token.tokens));
    case "heading":
      return createElement("p", { key, className: "ct-thoughts-heading" }, render(token.tokens));
    case "strong":
    case "em":
    case "del":
    case "blockquote":
      return createElement(token.type, { key }, render(token.tokens));
    case "codespan":
      return createElement("code", { key }, token.text);
    case "code":
      return createElement("pre", { key }, createElement("code", null, token.text));
    case "list":
      return token.ordered
        ? createElement("ol", { key, start: token.start || 1 }, render(token.items))
        : createElement("ul", { key }, render(token.items));
    case "list_item":
      return createElement("li", { key }, render(token.tokens));
    case "checkbox":
      return token.checked ? "☑ " : "☐ ";
    default:
      return null;
  }
}

export function thoughtsMarkdown(text: string) {
  return render(lexMarkdown(text));
}
