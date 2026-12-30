import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { labels } from "./labels.ts";

export function InlineDetail({
  children,
  footer,
  quoteId,
}: {
  children: ReactNode;
  footer?: ReactNode;
  quoteId?: number | string;
}) {
  const t = labels[useLocale()];
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el) return;
    const check = () => {
      const next = el.scrollHeight > el.clientHeight + 1;
      setOverflow((prev) => (prev === next ? prev : next));
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(el);
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      className="cg-inline-detail"
      {...(quoteId !== undefined ? { "data-ct-quote": quoteId } : {})}
    >
      <div
        ref={scrollRef}
        className="cg-detail-scroll"
        data-detail-scroll="true"
        data-overflow={overflow ? "true" : "false"}
        {...(overflow ? { tabIndex: 0, role: "region", "aria-label": t.detailScrollRegion } : {})}
      >
        <div ref={contentRef} className="cg-detail-content">
          {children}
        </div>
      </div>
      {footer ? <div className="cg-detail-foot">{footer}</div> : null}
    </div>
  );
}
