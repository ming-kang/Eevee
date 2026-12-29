import { blockText } from "./block-text.ts";

const BLOCK = ".genui";
const CONTROLS = "button, input, textarea, [role=combobox], [role=slider], [role=button]";

function selectedBlocks(range: Range): Element[] {
  const { commonAncestorContainer: node } = range;
  const root = node instanceof Element ? node : node.parentElement;
  const within = root?.closest(BLOCK);
  if (within) return range.cloneContents().querySelector(CONTROLS) ? [within] : [];
  return [...(root?.querySelectorAll(BLOCK) ?? [])].filter((block) => range.intersectsNode(block));
}

/** The selected text, with any block whose controls it reaches into written out as it stands. */
export function selectionText(range: Range, text: string): string {
  const blocks = selectedBlocks(range);
  if (!blocks.length) return text;
  const pieces: (string | undefined)[] = [];
  const rest = range.cloneRange();
  for (const block of blocks) {
    if (!block.contains(rest.startContainer)) {
      const before = rest.cloneRange();
      before.setEndBefore(block);
      pieces.push(before.toString());
    }
    pieces.push(blockText(block)?.current() ?? block.textContent);
    if (block.contains(rest.endContainer)) rest.collapse();
    else rest.setStartAfter(block);
  }
  pieces.push(rest.toString());
  return pieces
    .map((piece) => piece?.trim())
    .filter(Boolean)
    .join("\n\n");
}
