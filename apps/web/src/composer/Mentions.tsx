import { type RefObject, useLayoutEffect, useRef } from "react";
import { messageMentions } from "../lib/message-mentions.ts";

export function Mentions({
  text,
  area,
}: {
  text: string;
  area: RefObject<HTMLTextAreaElement | null>;
}) {
  const ranges = text.length < 1000 ? messageMentions(text) : [];
  const overlay = useRef<HTMLDivElement>(null);
  const visible = ranges.length > 0;
  useLayoutEffect(() => {
    const node = area.current;
    const mirror = overlay.current;
    if (!visible || !node || !mirror) return;
    const sync = () => {
      mirror.scrollTop = node.scrollTop;
    };
    const resize = () => {
      mirror.style.width = `${node.clientWidth}px`;
      mirror.style.height = `${node.clientHeight}px`;
      sync();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    node.addEventListener("scroll", sync);
    resize();
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", sync);
    };
  }, [area, visible]);
  if (!visible) return null;
  let offset = 0;
  return (
    <div className="cmp-mentions" aria-hidden="true">
      <div ref={overlay}>
        {ranges.map(({ start, end }) => {
          const plain = text.slice(offset, start);
          offset = end;
          return [plain, <span key={start}>{text.slice(start, end)}</span>];
        })}
        {text.slice(offset)}
        {"\u200b"}
      </div>
    </div>
  );
}
