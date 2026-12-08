export type SelectedSource = { text: string; start?: number; end?: number };

export const editorSelections = new WeakMap<Element, () => SelectedSource | undefined>();

const elementOf = (node: Node) => (node instanceof Element ? node : node.parentElement);

function sharedAncestor(range: Range, selector: string) {
  const start = elementOf(range.startContainer)?.closest(selector);
  return start && start === elementOf(range.endContainer)?.closest(selector) ? start : undefined;
}

const lineCount = (text: string) => text.replace(/\n$/, "").split("\n").length;

export function selectedSource(range: Range, text: string): SelectedSource {
  const editor = sharedAncestor(range, ".document-editor");
  if (editor) {
    const picked = editorSelections.get(editor)?.();
    if (picked?.text.trim()) return picked;
  }
  const code = sharedAncestor(range, "pre.code-preview");
  if (code) {
    const before = document.createRange();
    before.selectNodeContents(code);
    before.setEnd(range.startContainer, range.startOffset);
    const start = before.toString().split("\n").length;
    return { text, start, end: start + lineCount(range.toString()) - 1 };
  }
  return { text };
}
