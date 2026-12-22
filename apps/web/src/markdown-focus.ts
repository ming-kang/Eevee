import type { Marked, Token } from "marked";
import { bodyStart, type DocumentView, intersects } from "./preview-focus.ts";

const MAX_FOCUSED_BLOCK_LINES = 12;

function* spans(tokens: Token[], line: number, source: string) {
  let offset = 0;
  for (const token of tokens) {
    if (!source.startsWith(token.raw, offset)) return;
    const start = line;
    line += token.raw.match(/\n/g)?.length ?? 0;
    const end = line - (token.raw.match(/\n+$/)?.[0].length ?? 0);
    yield { token, start, end };
    offset += token.raw.length;
  }
}

function* blocks(tokens: Token[], line: number, source: string) {
  for (const block of spans(tokens, line, source)) {
    if (block.token.type === "list") {
      yield* spans(block.token.items, block.start, block.token.raw);
    } else if (block.token.type !== "space") {
      yield block;
    }
  }
}

export function documentMarkdown(
  create: (attributes: ReadonlyMap<Token, string>) => Marked,
  body: string,
  { source: file, focus }: DocumentView,
) {
  const first = bodyStart(file, body);
  if (focus && focus.start < first) return;
  const source = body.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const attributes = new Map<Token, string>();
  const md = create(attributes);
  const tokens = md.lexer(source);
  let through = 0;
  for (const { token, start, end } of blocks(tokens, first, source)) {
    let look = ` data-lines="${start}-${end}"`;
    if (focus && intersects({ start, end }, focus)) {
      if (!through && start > focus.start) return;
      if (token.type === "def" || token.type === "html" || end - start >= MAX_FOCUSED_BLOCK_LINES)
        return;
      look += " data-preview-focus";
      through = end;
    }
    attributes.set(token, look);
  }
  if (focus && through < focus.end) return;

  let html = "";
  let from = 0;
  for (const [index, token] of tokens.entries()) {
    const look = attributes.get(token);
    if (!look) continue;
    const block = md.parser([token]);
    if (!/^<[a-z]/.test(block)) {
      if (look.endsWith("focus")) return;
      continue;
    }
    html += md.parser(tokens.slice(from, index)) + block.replace(/^<[\w-]+/, `$&${look}`);
    from = index + 1;
  }
  return html + md.parser(tokens.slice(from));
}
