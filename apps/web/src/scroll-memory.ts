import { type RefObject, useEffect, useRef } from "react";

const LIMIT = 100;
const RESTORE_MS = 2000;

type Position = { readonly top: number; readonly left: number };

export function createScrollMemory(limit = LIMIT) {
  const positions = new Map<string, Position>();
  return {
    get: (key: string) => positions.get(key),
    set(key: string, position: Position) {
      positions.delete(key);
      positions.set(key, position);
      const [oldest] = positions.keys();
      if (positions.size > limit && oldest !== undefined) positions.delete(oldest);
    },
  };
}

const memory = createScrollMemory();
const SCROLLER = ".document-view .scroll";

export function useScrollMemory(
  scope: RefObject<HTMLElement | null>,
  key: string,
  { ready, restore }: { ready: boolean; restore: boolean },
) {
  const wanted = useRef(restore);
  wanted.current = restore;
  useEffect(() => {
    const root = scope.current;
    if (!ready || !root) return;
    const saved = wanted.current ? memory.get(key) : undefined;
    let restoring = saved !== undefined && (saved.top > 0 || saved.left > 0);
    let frame: number | undefined;
    const deadline = performance.now() + RESTORE_MS;
    const stop = () => {
      restoring = false;
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
    const place = () => {
      const scroller = root.querySelector(SCROLLER);
      if (scroller && saved) {
        scroller.scrollTo({ ...saved, behavior: "instant" });
        if (Math.abs(scroller.scrollTop - saved.top) < 2) return stop();
      }
      if (performance.now() > deadline) return stop();
      frame = requestAnimationFrame(place);
    };
    if (restoring) place();
    const remember = ({ target }: Event) => {
      if (restoring || !(target instanceof HTMLElement) || !target.matches(SCROLLER)) return;
      if (target.getClientRects().length === 0) return;
      memory.set(key, { top: target.scrollTop, left: target.scrollLeft });
    };
    root.addEventListener("scroll", remember, { capture: true, passive: true });
    root.addEventListener("wheel", stop, { passive: true });
    root.addEventListener("pointerdown", stop);
    root.addEventListener("keydown", stop);
    return () => {
      stop();
      root.removeEventListener("scroll", remember, true);
      root.removeEventListener("wheel", stop);
      root.removeEventListener("pointerdown", stop);
      root.removeEventListener("keydown", stop);
    };
  }, [scope, key, ready]);
}
