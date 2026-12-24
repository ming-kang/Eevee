export interface GenuiFence {
  raw: string;
  code: string;
  info: string;
  closed: boolean;
}

export interface MarkdownToken {
  type: string;
  raw: string;
  text?: string;
  codeBlockStyle?: string;
}

const OPENING = /^ {0,3}(`{3,}|~{3,})([^\n]*)\n/;
const CANDIDATE = /^ {0,3}(?:`{3,}|~{3,})[ \t]*genui(?:[ \t]|$)/im;

/** Cheap test before lexing. It may also match a fence nested in other Markdown. */
export const mayHoldGenui = (source: string) => CANDIDATE.test(source);

/** Reads one top-level marked token. While streaming, a half-written closing fence is left out of the code. */
export function genuiFence(token: MarkdownToken): GenuiFence | undefined {
  if (token.type !== "code" || token.codeBlockStyle === "indented") return undefined;
  const [opening = "", fence = "", rawInfo = ""] = OPENING.exec(token.raw) ?? [];
  const info = rawInfo.trim();
  if (!opening || info.split(/\s+/)[0]?.toLowerCase() !== "genui") return undefined;
  const text = token.text ?? "";
  const last = token.raw.slice(opening.length).trimEnd().split("\n").at(-1)?.trim() ?? "";
  const marks = [...last].every((char) => char === fence[0]);
  const closed = last.length >= fence.length && marks;
  const partial = !closed && last.length > 0 && marks && !token.raw.endsWith("\n");
  return {
    raw: token.raw,
    code: partial ? text.slice(0, text.lastIndexOf("\n") + 1) : text,
    info,
    closed,
  };
}

export const genuiFences = (tokens: readonly MarkdownToken[]): GenuiFence[] =>
  tokens.flatMap((token) => genuiFence(token) ?? []);
