export function fontLine(node: HTMLElement) {
  const doc = node.ownerDocument;
  if (doc.fonts.status !== "loading" || !node.clientHeight) return;
  const width = node.clientWidth;
  const { left, top } = node.getBoundingClientRect();
  const caret = doc.caretPositionFromPoint?.(
    left + width / 2,
    top + Math.min(100, node.clientHeight / 4),
  );
  if (caret?.offsetNode.nodeType !== 3 || !node.contains(caret.offsetNode)) return;
  const { offsetNode, offset } = caret;
  const paragraph = offsetNode.parentElement?.closest(".md-view p");
  if (!paragraph || paragraph.getBoundingClientRect().top > top - node.clientHeight / 2) return;
  const range = doc.createRange();
  range.setStart(offsetNode, offset);
  const inset = range.getBoundingClientRect().top - top;
  if (inset < 0 || inset >= node.clientHeight) return;
  return () => {
    if (
      node.clientWidth !== width ||
      range.startContainer !== offsetNode ||
      range.startOffset !== offset ||
      !node.contains(offsetNode) ||
      !doc.getSelection()?.isCollapsed
    )
      return false;
    const delta = range.getBoundingClientRect().top - node.getBoundingClientRect().top - inset;
    if (Math.abs(delta) > 0.5) node.scrollTop += delta;
    return true;
  };
}
