import { type ReactNode, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { scrollEdges } from "./scroll-fade.ts";
import "./ScrollFade.css";

export function ScrollFade({
  children,
  label,
  followTail = false,
  onRead,
}: {
  children: ReactNode;
  label: string;
  followTail?: boolean;
  onRead?: () => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [edges, setEdges] = useState({ overflow: false, above: false, below: false });
  const read = useEffectEvent(() => onRead?.());

  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !content.current) return;
    const measure = () => {
      const next = scrollEdges(node);
      pinned.current = !next.below;
      setEdges((prev) =>
        prev.above === next.above && prev.below === next.below && prev.overflow === next.overflow
          ? prev
          : next,
      );
    };
    const resize = () => {
      if (followTail && pinned.current) node.scrollTop = node.scrollHeight;
      measure();
    };
    const pause = () => {
      pinned.current = false;
      read();
    };
    const scroll = () => {
      measure();
      if (!pinned.current) read();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    observer.observe(content.current);
    node.addEventListener("scroll", scroll);
    node.addEventListener("focusin", pause);
    node.addEventListener("pointerdown", pause);
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", scroll);
      node.removeEventListener("focusin", pause);
      node.removeEventListener("pointerdown", pause);
    };
  }, [followTail]);

  return (
    <div className="ui-scroll-fade" data-above={edges.above} data-below={edges.below}>
      <div
        className="ui-scroll-fade-view"
        ref={viewport}
        data-detail-scroll="true"
        {...(edges.overflow ? { tabIndex: 0, role: "region", "aria-label": label } : {})}
      >
        <div ref={content}>{children}</div>
      </div>
    </div>
  );
}
