import { BookOpen, FileText, Quote } from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { composedSelectionRange } from "./document-quote.ts";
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
  const hasSelection = useRef(false);
  useEffect(() => {
    let rafId: number | undefined;

    function clearSelection() {
      if (hasSelection.current) {
        hasSelection.current = false;
        setSelected(undefined);
      }
    }

    function update() {
      rafId = undefined;
      const selection = window.getSelection();
      if (!selection?.rangeCount || selection.isCollapsed) {
        clearSelection();
        return;
      }
      const panel = scope.current;
      if (!panel || panel.closest("[inert], [hidden]")) {
        clearSelection();
        return;
      }
      const range = composedSelectionRange(selection, panel);
      const text = selection.toString().trim();
      if (!range || !text) {
        clearSelection();
        return;
      }
      const bounds = panel.getBoundingClientRect();
      const rect = range.getBoundingClientRect();
      if (rect.bottom < bounds.top || rect.top > bounds.bottom) {
        clearSelection();
        return;
      }
      hasSelection.current = true;
      setSelected({
        text,
        range: range.cloneRange(),
        x: Math.max(48, Math.min(window.innerWidth - 48, rect.left + rect.width / 2)),
        y: Math.max(bounds.top + 28, rect.top - 6),
      });
    }

    function scheduleUpdate() {
      if (!hasSelection.current) {
        const selection = window.getSelection();
        if (!selection?.rangeCount || selection.isCollapsed) return;
      }
      if (rafId === undefined) rafId = requestAnimationFrame(update);
    }

    document.addEventListener("selectionchange", update);
    window.addEventListener("scroll", scheduleUpdate, { capture: true, passive: true });
    window.addEventListener("resize", scheduleUpdate, { passive: true });
    return () => {
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      document.removeEventListener("selectionchange", update);
      window.removeEventListener("scroll", scheduleUpdate, true);
      window.removeEventListener("resize", scheduleUpdate);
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
        hasSelection.current = false;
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
  return open && !(anchor.kind === "file" && anchor.revision) ? (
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
