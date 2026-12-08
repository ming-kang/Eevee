import { BookOpen, FileText, Quote } from "lucide-react";
import { type RefObject, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "./i18n.tsx";
import { type QuoteAnchor, quoteAnchorLabel } from "./quote.ts";

export function SelectionQuote({
  scope,
  quote,
  format,
}: {
  scope: RefObject<HTMLElement | null>;
  quote: (text: string) => void;
  format?: (range: Range, text: string) => string;
}) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<{ text: string; range: Range; x: number; y: number }>();
  useEffect(() => {
    function update() {
      const selection = window.getSelection();
      const panel = scope.current;
      if (
        !selection?.rangeCount ||
        selection.isCollapsed ||
        !panel ||
        panel.closest("[inert], [hidden]")
      ) {
        setSelected(undefined);
        return;
      }
      const range = selection.getRangeAt(0);
      const text = selection.toString().trim();
      if (!panel.contains(range.startContainer) || !panel.contains(range.endContainer) || !text) {
        setSelected(undefined);
        return;
      }
      const bounds = panel.getBoundingClientRect();
      const rect = range.getBoundingClientRect();
      if (rect.bottom < bounds.top || rect.top > bounds.bottom) {
        setSelected(undefined);
        return;
      }
      setSelected({
        text,
        range: range.cloneRange(),
        x: Math.max(48, Math.min(window.innerWidth - 48, rect.left + rect.width / 2)),
        y: Math.max(bounds.top + 28, rect.top - 6),
      });
    }
    document.addEventListener("selectionchange", update);
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      document.removeEventListener("selectionchange", update);
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [scope]);
  if (!selected) return null;
  return createPortal(
    <button
      className="quote-selection"
      type="button"
      style={{ left: selected.x, top: selected.y }}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        quote(format ? format(selected.range, selected.text) : selected.text);
        window.getSelection()?.removeAllRanges();
        setSelected(undefined);
      }}
    >
      <Quote /> {t("Quote")}
    </button>,
    document.body,
  );
}

export function QuoteAnchorLabel({
  anchor,
  open,
}: {
  anchor: QuoteAnchor;
  open?: (anchor: QuoteAnchor) => void;
}) {
  const { t } = useI18n();
  const label = quoteAnchorLabel(anchor);
  const Icon = anchor.kind === "note" ? BookOpen : FileText;
  const content = (
    <>
      <Icon aria-hidden="true" />
      <span>{label}</span>
    </>
  );
  return open ? (
    <button
      type="button"
      className="quote-anchor"
      title={t("Open {source}", { source: label })}
      onClick={(event) => {
        event.stopPropagation();
        open(anchor);
      }}
    >
      {content}
    </button>
  ) : (
    <span className="quote-anchor" title={label}>
      {content}
    </span>
  );
}
