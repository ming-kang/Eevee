import {
  type RefObject,
  useCallback,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  decorateHeadings,
  type HeadingItem,
  jumpTopFor,
  measureTops,
  readingAt,
  scrollStops,
  shouldShowOutline,
} from "./headings.ts";

export type ReadingPosition = { index: number; ratio: number };
export type RailSize = { width: number; height: number };

function sameItems(a: readonly HeadingItem[], b: readonly HeadingItem[]) {
  if (a.length !== b.length) return false;
  return a.every((item, i) => {
    const other = b[i];
    return (
      other !== undefined &&
      item.el === other.el &&
      item.level === other.level &&
      item.preview === other.preview &&
      item.occurrence === other.occurrence &&
      item.duplicates === other.duplicates
    );
  });
}

export function useDocumentHeadings(options: {
  scrollerRef: RefObject<HTMLElement | null>;
  active: boolean;
  collect: (scroller: HTMLElement) => HTMLElement[];
  remapKey?: unknown;
}) {
  const { scrollerRef, active, collect, remapKey } = options;
  const collectEvent = useEffectEvent(collect);
  const [items, setItems] = useState<HeadingItem[]>([]);
  const [canScroll, setCanScroll] = useState(false);
  const [reading, setReading] = useState<ReadingPosition>({ index: 0, ratio: 0 });
  const [size, setSize] = useState<RailSize>({ width: 0, height: 0 });
  const stopsRef = useRef<number[]>([]);
  const confirmedRef = useRef<number | undefined>(undefined);
  const elementsRef = useRef<HTMLElement[]>([]);
  const flashRef = useRef<{ el: HTMLElement; timer: ReturnType<typeof setTimeout> } | undefined>(
    undefined,
  );

  const updateReading = useEffectEvent(() => {
    const scroller = scrollerRef.current;
    if (!active || !scroller?.clientHeight) return;
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const next = readingAt(stopsRef.current, scroller.scrollTop, maxScroll, confirmedRef.current);
    if (!next.pinned && confirmedRef.current !== undefined) confirmedRef.current = undefined;
    setReading((prev) =>
      prev.index === next.index && Math.abs(prev.ratio - next.ratio) < 0.002 ? prev : next,
    );
  });

  const remap = useEffectEvent(() => {
    const scroller = scrollerRef.current;
    if (!active || !scroller?.clientHeight) return;
    const elements = collectEvent(scroller);
    const tops = measureTops(scroller, elements);
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    stopsRef.current = scrollStops(tops, scroller.clientHeight, maxScroll);
    if (confirmedRef.current !== undefined) {
      const pinned = elementsRef.current[confirmedRef.current];
      const index = pinned ? elements.indexOf(pinned) : -1;
      confirmedRef.current = index < 0 ? undefined : index;
    }
    elementsRef.current = elements;
    const nextItems = decorateHeadings(elements);
    setItems((prev) => (sameItems(prev, nextItems) ? prev : nextItems));
    setCanScroll(shouldShowOutline(elements.length, scroller.scrollHeight, scroller.clientHeight));
    const width = scroller.offsetWidth;
    if (!scroller.previousElementSibling?.classList.contains("heading-outline")) {
      scroller.style.setProperty("--heading-gutter", `${width - scroller.clientWidth}px`);
    }
    setSize((prev) => {
      const height = scroller.clientHeight;
      return prev.width === width && prev.height === height ? prev : { width, height };
    });
    updateReading();
  });

  useLayoutEffect(() => {
    void remapKey;
    if (!active) {
      confirmedRef.current = undefined;
      return;
    }
    remap();
  }, [active, remapKey]);

  useLayoutEffect(() => {
    if (!active) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    let frame: number | undefined;
    let frameMode: "remap" | "reading" = "reading";
    const schedule = (mode: "remap" | "reading") => {
      if (mode === "remap") frameMode = "remap";
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        const run = frameMode;
        frameMode = "reading";
        if (run === "remap") remap();
        else updateReading();
      });
    };
    const onScroll = () => schedule("reading");
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const resize = new ResizeObserver(() => schedule("remap"));
    resize.observe(scroller);
    for (const child of Array.from(scroller.children)) resize.observe(child);
    const mutation = new MutationObserver(() => schedule("remap"));
    mutation.observe(scroller, { childList: true, subtree: true, characterData: true });
    schedule("remap");
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      resize.disconnect();
      mutation.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [active, scrollerRef]);

  useLayoutEffect(
    () => () => {
      if (flashRef.current) {
        clearTimeout(flashRef.current.timer);
        flashRef.current.el.classList.remove("heading-outline-flash");
        flashRef.current = undefined;
      }
    },
    [],
  );

  const flash = useCallback((el: HTMLElement) => {
    if (flashRef.current) {
      clearTimeout(flashRef.current.timer);
      flashRef.current.el.classList.remove("heading-outline-flash");
    }
    el.classList.add("heading-outline-flash");
    flashRef.current = {
      el,
      timer: setTimeout(() => {
        el.classList.remove("heading-outline-flash");
        flashRef.current = undefined;
      }, 1400),
    };
  }, []);

  const jumpTo = useCallback(
    (index: number) => {
      const scroller = scrollerRef.current;
      const el = elementsRef.current[index];
      if (!scroller || !el || !scroller.clientHeight) return;
      scroller.scrollTop = jumpTopFor(scroller, el);
      confirmedRef.current = index;
      flash(el);
      updateReading();
    },
    [scrollerRef, flash],
  );

  const jumpToBottom = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller?.clientHeight) return;
    confirmedRef.current = undefined;
    scroller.scrollTop = scroller.scrollHeight;
    updateReading();
  }, [scrollerRef]);

  const visible = active && canScroll && items.length >= 2;
  return { items, reading, size, visible, jumpTo, jumpToBottom };
}
