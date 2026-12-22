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

export type OverlayStack = {
  readonly count: number;
  closeTop(): void;
  subscribe(listener: () => void): void;
};

export function createOverlayStack() {
  const closers: Array<() => void> = [];
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  return {
    get count() {
      return closers.length;
    },
    closeTop() {
      closers.at(-1)?.();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
    },
    push(close: () => void) {
      const closer = () => close();
      closers.push(closer);
      changed();
      return () => {
        const index = closers.indexOf(closer);
        if (index === -1) return;
        closers.splice(index, 1);
        changed();
      };
    },
  };
}

export const overlays = createOverlayStack();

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

export function useOverlay(open: boolean, close: () => void) {
  const latest = useRef(close);
  useLayoutEffect(() => {
    latest.current = close;
  }, [close]);
  useEscapeLayer(open, close);
  useLayoutEffect(() => {
    if (open) return overlays.push(() => latest.current());
  }, [open]);
}
