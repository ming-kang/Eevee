import type { Marked, Token } from "marked";
import { bodyStart, type DocumentFocus, intersects } from "./preview-focus.ts";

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

export function focusedMarkdown(
  create: (selected: ReadonlySet<Token>) => Marked,
  body: string,
  focus: DocumentFocus,
) {
  const first = bodyStart(focus.source, body);
  if (focus.start < first) return;
  const source = body.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const selected = new Set<Token>();
  const md = create(selected);
  const tokens = md.lexer(source);
  let through = 0;
  for (const block of blocks(tokens, first, source)) {
    if (block.start > focus.end) break;
    if (!intersects(block, focus)) continue;
    const { token, start, end } = block;
    if (!selected.size && start > focus.start) return;
    if (token.type === "def" || token.type === "html" || end - start >= MAX_FOCUSED_BLOCK_LINES)
      return;
    selected.add(token);
    through = end;
  }
  if (through < focus.end) return;

  let html = "";
  let from = 0;
  for (const [index, token] of tokens.entries()) {
    if (!selected.has(token)) continue;
    html += md.parser(tokens.slice(from, index));
    const block = md.parser([token]);
    if (!/^<[a-z]/.test(block)) return;
    html += block.replace(/^<[\w-]+/, "$& data-preview-focus");
    from = index + 1;
  }
  return html + md.parser(tokens.slice(from));
}
