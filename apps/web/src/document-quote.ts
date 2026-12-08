export type SelectedSource = { text: string; start?: number; end?: number };

export const editorSelections = new WeakMap<Element, () => SelectedSource | undefined>();

const elementOf = (node: Node) => (node instanceof Element ? node : node.parentElement);

function sharedAncestor(range: Range, selector: string) {
  const start = elementOf(range.startContainer)?.closest(selector);
  return start && start === elementOf(range.endContainer)?.closest(selector) ? start : undefined;
}

const lineCount = (text: string) => text.replace(/\n$/, "").split("\n").length;

function diffSelection(range: Range, text: string): SelectedSource | undefined {
  const table = sharedAncestor(range, "table.diff-table");
  const first = elementOf(range.startContainer)?.closest("tr.diff-line");
  const last = elementOf(range.endContainer)?.closest("tr.diff-line");
  if (!table || !first || !last) return undefined;
  const rows = Array.from(table.querySelectorAll<HTMLElement>("tr.diff-line"));
  const picked = rows.slice(
    rows.indexOf(first as HTMLElement),
    rows.indexOf(last as HTMLElement) + 1,
  );
  const lines = picked.flatMap((row) => (row.dataset.line ? [Number(row.dataset.line)] : []));
  if (!lines.length) return { text };
  const source =
    picked.length > 1
      ? picked.map((row) => row.querySelector(".diff-code")?.textContent ?? "").join("\n")
      : text;
  return { text: source, start: Math.min(...lines), end: Math.max(...lines) };
}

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
  return diffSelection(range, text) ?? { text };
}
