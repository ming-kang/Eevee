import { memo, useLayoutEffect, useRef } from "react";

export const Formula = memo(function Formula({
  text,
  display,
}: {
  text: string;
  display: boolean;
}) {
  const element = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return;
    node.textContent = text;
    if (text.length > 8192) return;
    let current = true;
    void Promise.all([import("katex"), import("katex/dist/katex.min.css")])
      .then(([{ default: katex }]) => {
        if (current)
          katex.render(text, node, {
            displayMode: display,
            throwOnError: false,
            trust: false,
            strict: "ignore",
            maxSize: 12,
            maxExpand: 100,
            errorColor: "var(--danger)",
          });
      })
      .catch(() => {
        if (current) node.textContent = text;
      });
    return () => {
      current = false;
    };
  }, [text, display]);
  return <span className="md-formula" data-display={display} ref={element} />;
});
