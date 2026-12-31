import { type RefObject, useLayoutEffect, useState } from "react";

export function useLineClipped(
  rootRef: RefObject<HTMLElement | null>,
  selector: string,
  content: string,
  enabled: boolean,
): boolean {
  const [clipped, setClipped] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: text changes alter scrollWidth without resizing border boxes
  useLayoutEffect(() => {
    if (!enabled) return;
    const el = rootRef.current?.querySelector<HTMLElement>(selector);
    if (!el) return;
    const check = () => {
      const next = el.scrollWidth > el.clientWidth + 1;
      setClipped((prev) => (prev === next ? prev : next));
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(el);
    document.fonts?.ready.then(check, () => {});
    return () => observer.disconnect();
  }, [rootRef, selector, content, enabled]);
  return enabled ? clipped : false;
}
