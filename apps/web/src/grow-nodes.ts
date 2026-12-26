function sameKind(left: Node, right: Node) {
  return left.nodeType === right.nodeType && left.nodeName === right.nodeName;
}

/** An image that is given another file keeps showing the old one until the new one has loaded. */
function isAnotherFile(before: Node, after: Node) {
  if (!(before instanceof HTMLImageElement && after instanceof HTMLImageElement)) return false;
  const src = after.getAttribute("src");
  return before.getAttribute("src") !== src && !src?.startsWith("data:");
}

function growText(shown: CharacterData, before: string, after: string) {
  if (before === after) return;
  if (after.startsWith(before) && shown.data === before)
    shown.appendData(after.slice(before.length));
  else shown.data = after;
}

function growAttributes(shown: Element, before: Element, after: Element) {
  for (const { name, value } of after.attributes)
    if (before.getAttribute(name) !== value) shown.setAttribute(name, value);
  for (const { name } of before.attributes)
    if (!after.hasAttribute(name)) shown.removeAttribute(name);
}

export function growNodes(shown: Element, before: ParentNode, after: ParentNode) {
  const next = Array.from(after.childNodes);
  const previous = Array.from(before.childNodes);
  const current = Array.from(shown.childNodes);
  const fresh = (node: Node) => shown.ownerDocument.importNode(node, true);
  if (current.length !== previous.length) {
    shown.replaceChildren(...next.map(fresh));
    return;
  }
  next.forEach((node, index) => {
    const old = previous[index];
    const live = current[index];
    if (!old || !live) shown.append(fresh(node));
    else if (!sameKind(old, node) || !sameKind(live, node) || isAnotherFile(old, node))
      live.replaceWith(fresh(node));
    else if (node instanceof Element) {
      growAttributes(live as Element, old as Element, node);
      growNodes(live as Element, old as Element, node);
    } else growText(live as CharacterData, old.nodeValue ?? "", node.nodeValue ?? "");
  });
  for (const extra of current.slice(next.length)) extra.remove();
}
