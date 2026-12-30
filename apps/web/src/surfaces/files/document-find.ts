function textRange(nodes: Text[], start: number, end: number) {
  const range = document.createRange();
  let at = 0;
  for (const node of nodes) {
    const next = at + node.length;
    if (at <= start && start < next) range.setStart(node, start - at);
    if (end <= next) {
      range.setEnd(node, end - at);
      return range;
    }
    at = next;
  }
}

export function findPassages(root: HTMLElement | null, query: string) {
  if (!root || !query) return;
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "igu");
  const groups: { nodes: Text[]; offsets: number[]; first: number }[] = [];
  let count = 0;
  let nodes: Text[] = [];
  function flush() {
    if (!nodes.length) return;
    const text = nodes.map((node) => node.data).join("");
    const offsets = Array.from(text.matchAll(pattern), (hit) => hit.index);
    if (offsets.length) groups.push({ nodes, offsets, first: count });
    count += offsets.length;
    nodes = [];
  }
  function collect(parent: Element) {
    for (const child of parent.childNodes) {
      if (child instanceof Text) nodes.push(child);
      else if (child instanceof Element) {
        if (child.matches("button,svg,script,style,br,[hidden],[aria-hidden=true]")) flush();
        else if (child.matches("a,b,strong,i,em,del,span,code,bdi")) collect(child);
        else {
          flush();
          collect(child);
          flush();
        }
      }
    }
  }
  collect(root);
  flush();
  return {
    count,
    range(index: number) {
      const group = groups.findLast((item) => item.first <= index);
      if (!group) return;
      const offset = group.offsets[index - group.first];
      if (offset !== undefined) return textRange(group.nodes, offset, offset + query.length);
    },
  };
}
