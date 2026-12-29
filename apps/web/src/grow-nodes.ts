function sameKind(left: Node, right: Node) {
  return left.nodeType === right.nodeType && left.nodeName === right.nodeName;
}

/** An image that is given another file keeps showing the old one until the new one has loaded. */
function isAnotherFile(before: Node, after: Node) {
  if (before.nodeType !== 1 || after.nodeType !== 1 || before.nodeName !== "IMG") return false;
  const src = (after as Element).getAttribute("src");
  return (before as Element).getAttribute("src") !== src && !src?.startsWith("data:");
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

function growChildren(
  shown: Element,
  previous: ChildNode[],
  current: ChildNode[],
  next: ChildNode[],
) {
  const fresh = (node: ChildNode) => shown.ownerDocument.importNode(node, true);
  if (current.length !== previous.length) {
    const fragment = shown.ownerDocument.createDocumentFragment();
    for (const node of next) fragment.append(fresh(node));
    for (const node of current) node.remove();
    shown.append(fragment);
    return;
  }
  next.forEach((node, index) => {
    const old = previous[index];
    const live = current[index];
    if (!old || !live) shown.append(fresh(node));
    else if (!sameKind(old, node) || !sameKind(live, node) || isAnotherFile(old, node))
      live.replaceWith(fresh(node));
    else if (node.nodeType === 1) {
      growAttributes(live as Element, old as Element, node as Element);
      growChildren(
        live as Element,
        Array.from(old.childNodes),
        Array.from((live as Element).childNodes),
        Array.from(node.childNodes),
      );
    } else growText(live as CharacterData, old.nodeValue ?? "", node.nodeValue ?? "");
  });
  for (const extra of current.slice(next.length)) extra.remove();
}

export type StreamingHtmlDom = {
  root: Element;
  html: string;
  lockedHtml: string;
  lockedCount: number;
  tailBefore: DocumentFragment;
};

function parseFragment(doc: Document, html: string): DocumentFragment {
  const template = doc.createElement("template");
  template.innerHTML = html;
  return template.content;
}

export function applyStreamingHtml(
  shown: Element,
  html: string,
  lockedHtml: string,
  previous?: StreamingHtmlDom,
): StreamingHtmlDom {
  const parse = (value: string) => parseFragment(shown.ownerDocument, value);
  const prefix = html.startsWith(lockedHtml) ? lockedHtml : "";
  const tailHtml = html.slice(prefix.length);
  const tailFragment = parse(tailHtml);
  const tailCount = tailFragment.childNodes.length;

  if (
    previous &&
    previous.root === shown &&
    prefix.startsWith(previous.lockedHtml) &&
    shown.childNodes.length === previous.lockedCount + previous.tailBefore.childNodes.length
  ) {
    const lockedGrew = prefix.length > previous.lockedHtml.length;
    const nextNodes = lockedGrew
      ? Array.from(parse(html.slice(previous.lockedHtml.length)).childNodes)
      : Array.from(tailFragment.childNodes);
    const current: ChildNode[] = [];
    const all = shown.childNodes;
    for (let i = previous.lockedCount; i < all.length; i++) {
      const node = all[i];
      if (node) current.push(node);
    }
    growChildren(shown, Array.from(previous.tailBefore.childNodes), current, nextNodes);
    const lockedCount = lockedGrew ? shown.childNodes.length - tailCount : previous.lockedCount;
    if (lockedCount >= previous.lockedCount) {
      return { root: shown, html, lockedHtml: prefix, lockedCount, tailBefore: tailFragment };
    }
  }

  const beforeNodes =
    previous && previous.root === shown ? Array.from(parse(previous.html).childNodes) : [];
  growChildren(
    shown,
    beforeNodes,
    Array.from(shown.childNodes),
    Array.from(parse(html).childNodes),
  );
  return {
    root: shown,
    html,
    lockedHtml: prefix,
    lockedCount: shown.childNodes.length - tailCount,
    tailBefore: tailFragment,
  };
}
