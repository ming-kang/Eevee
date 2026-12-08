import { useLayoutEffect, useRef } from "react";

export function createEscapeStack(target: EventTarget) {
  const layers: Array<() => void> = [];

  function handle(event: Event) {
    const key = event as KeyboardEvent;
    const top = layers.at(-1);
    if (
      !top ||
      key.key !== "Escape" ||
      key.defaultPrevented ||
      key.isComposing ||
      key.keyCode === 229
    )
      return;
    key.preventDefault();
    key.stopPropagation();
    if (!key.repeat) top();
  }

  return (onEscape: () => void) => {
    const layer = () => onEscape();
    if (layers.length === 0) target.addEventListener("keydown", handle, true);
    layers.push(layer);
    return () => {
      const index = layers.indexOf(layer);
      if (index === -1) return;
      layers.splice(index, 1);
      if (layers.length === 0) target.removeEventListener("keydown", handle, true);
    };
  };
}

let pushLayer: ReturnType<typeof createEscapeStack> | undefined;

export function useEscapeLayer(active: boolean, onEscape: () => void) {
  const latest = useRef(onEscape);
  useLayoutEffect(() => {
    latest.current = onEscape;
  }, [onEscape]);
  useLayoutEffect(() => {
    if (!active) return;
    pushLayer ??= createEscapeStack(document);
    return pushLayer(() => latest.current());
  }, [active]);
}
