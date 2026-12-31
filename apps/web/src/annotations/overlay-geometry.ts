import type { Annotation } from "@eevee/protocol";
import { type RectBox, rectBox } from "./placement.ts";

export function rectFromDom(dom: DOMRect): RectBox {
  return rectBox(dom.left, dom.top, dom.width, dom.height);
}

export function unionBoxes(boxes: readonly RectBox[]): RectBox | undefined {
  const valid = boxes.filter((b) => b.width > 0 || b.height > 0);
  if (!valid.length) return;
  const left = Math.min(...valid.map((b) => b.left));
  const top = Math.min(...valid.map((b) => b.top));
  const right = Math.max(...valid.map((b) => b.right));
  const bottom = Math.max(...valid.map((b) => b.bottom));
  return rectBox(left, top, right - left, bottom - top);
}

export function rangeAnchorBox(range?: Range): RectBox | undefined {
  if (!range) return;
  try {
    if (range.commonAncestorContainer?.isConnected === false) return;
    const rects = Array.from(range.getClientRects())
      .filter((r) => r.width > 0.5 || r.height > 0.5)
      .map(rectFromDom);
    if (rects.length) {
      const first = rects[0];
      const last = rects[rects.length - 1];
      if (first && last)
        return rectBox(
          first.left,
          first.top,
          Math.max(first.width, last.width),
          last.bottom - first.top,
        );
      return unionBoxes(rects);
    }
    const box = range.getBoundingClientRect();
    if (box.width || box.height) return rectFromDom(box);
  } catch {}
  return;
}

export function domSelectionBox(): RectBox | undefined {
  const sel = window.getSelection();
  if (sel?.rangeCount !== 1 || sel.isCollapsed) return;
  const range = sel.getRangeAt(0);
  if (elementOfNode(range.commonAncestorContainer)?.closest("[data-an-overlay]")) return;
  return rangeAnchorBox(range);
}

function elementOfNode(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

function codeLineBoxes(start: number, end: number): RectBox[] {
  const boxes: RectBox[] = [];
  for (const host of document.querySelectorAll(".fp-code")) {
    const roots: ParentNode[] = [host];
    for (const shadowHost of host.querySelectorAll("*")) {
      if (shadowHost.shadowRoot) roots.push(shadowHost.shadowRoot);
      if (roots.length > 6) break;
    }
    if (host.shadowRoot) roots.push(host.shadowRoot);
    for (const root of roots) {
      for (const el of root.querySelectorAll("[data-line], [data-line-number]")) {
        const n = Number(el.getAttribute("data-line") ?? el.getAttribute("data-line-number"));
        if (Number.isInteger(n) && n >= start && n <= end) {
          const box = el.getBoundingClientRect();
          if (box.width || box.height) boxes.push(rectFromDom(box));
        }
      }
    }
  }
  return boxes.slice(0, 80);
}

export function fallbackAnchorBox(item?: Annotation): RectBox | undefined {
  const code = item?.source?.kind === "file" ? item.source.start : undefined;
  if (code) {
    const lines = codeLineBoxes(
      code,
      item?.source?.kind === "file" ? (item.source.end ?? code) : code,
    );
    const box = unionBoxes(lines);
    if (box) return box;
    const host = document.querySelector(".fp-code");
    if (host) return rectFromDom(host.getBoundingClientRect());
  }
  const pane = document.querySelector(".app-content:not([hidden]), .hs-context .hs-scroll, main");
  return pane ? rectFromDom(pane.getBoundingClientRect()) : undefined;
}

function intersect(a: RectBox, b: RectBox): RectBox {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  return rectBox(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
}

export function boundsFor(node?: Node | null): RectBox {
  const view = rectBox(8, 8, window.innerWidth - 16, window.innerHeight - 16);
  let current = elementOfNode(node ?? null);
  for (let depth = 0; current && depth < 10; depth++) {
    const style = window.getComputedStyle(current);
    if (/(auto|scroll|overlay)/.test(style.overflowY)) {
      const box = rectFromDom(current.getBoundingClientRect());
      const inner = rectBox(
        box.left + 4,
        box.top + 4,
        Math.max(0, box.width - 8),
        Math.max(0, box.height - 8),
      );
      const next = intersect(view, inner);
      if (next.width >= 120 && next.height >= 80) return next;
      break;
    }
    current = current.parentElement;
  }
  return view;
}

export function intersectsBox(anchor: RectBox, bounds: RectBox): boolean {
  return (
    anchor.bottom > bounds.top &&
    anchor.top < bounds.bottom &&
    anchor.right > bounds.left &&
    anchor.left < bounds.right
  );
}
