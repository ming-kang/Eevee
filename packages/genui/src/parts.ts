import { Marked } from "marked";
import { type GenuiFence, genuiFence, genuiFences, mayHoldGenui } from "./fence.ts";

export type ReplyPart = { readonly kind: "markdown" | "block"; readonly text: string };

const markdown = new Marked({ gfm: true });

export const replyFences = (source: string): GenuiFence[] =>
  mayHoldGenui(source) ? genuiFences(markdown.lexer(source)) : [];

/** Splits a reply at the blocks `write` has text for. Other fences stay in the Markdown around them. */
export function splitReply(
  source: string,
  write: (code: string) => string | undefined,
): readonly ReplyPart[] {
  if (!mayHoldGenui(source)) return [{ kind: "markdown", text: source }];
  const parts: ReplyPart[] = [];
  let prose = "";
  const endProse = () => {
    if (prose.trim()) parts.push({ kind: "markdown", text: prose });
    prose = "";
  };
  for (const token of markdown.lexer(source)) {
    const fence = genuiFence(token);
    const text = fence?.closed ? write(fence.code) : undefined;
    if (text === undefined) prose += token.raw;
    else {
      endProse();
      parts.push({ kind: "block", text });
    }
  }
  endProse();
  return parts;
}

export function joinReply(parts: readonly ReplyPart[]): string {
  const [only] = parts;
  if (only && parts.length === 1) return only.text;
  return parts
    .map(({ text }) => text.replace(/^\n+/, "").trimEnd())
    .filter(Boolean)
    .join("\n\n");
}
