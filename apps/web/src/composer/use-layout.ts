import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { shouldExpand } from "./input-model.ts";

export function watchComposerSize(
  measure: HTMLDivElement,
  area: HTMLTextAreaElement,
  resize: () => void,
) {
  resize();
  const observer = new ResizeObserver(resize);
  observer.observe(measure);
  const fonts = area.ownerDocument.fonts;
  function fontsLoaded() {
    const follow =
      area.ownerDocument.activeElement === area &&
      area.selectionStart === area.value.length &&
      area.scrollTop + area.clientHeight >= Number.parseFloat(area.style.height) - 1;
    resize();
    if (follow) area.scrollTop = area.scrollHeight - area.clientHeight;
  }
  fonts.addEventListener("loadingdone", fontsLoaded);
  return () => {
    observer.disconnect();
    fonts.removeEventListener("loadingdone", fontsLoaded);
  };
}

export function useLayout(
  area: RefObject<HTMLTextAreaElement | null>,
  text: string,
  extras: boolean,
  active: boolean,
) {
  const probe = useRef<HTMLDivElement>(null);
  const [wrapped, setWrapped] = useState(false);
  const expanded = extras || text.includes("\n") || wrapped;
  useLayoutEffect(() => {
    const node = area.current;
    const measure = probe.current;
    if (!node || !measure || !active) return;
    function resize() {
      if (!node || !measure?.clientWidth) return;
      const line = Number.parseFloat(getComputedStyle(node).lineHeight);
      const next = shouldExpand(
        expanded,
        measure.scrollHeight,
        line,
        extras || text.includes("\n"),
      );
      setWrapped(next);
      const y = node.scrollTop;
      node.style.height = "0px";
      node.style.height = `${Math.max(Math.ceil(line), node.scrollHeight)}px`;
      if (y) node.scrollTop = y;
    }
    return watchComposerSize(measure, node, resize);
  }, [active, area, expanded, extras, text]);
  return { probe, expanded };
}
