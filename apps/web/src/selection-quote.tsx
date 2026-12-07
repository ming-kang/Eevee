import { Quote } from "lucide-react";
import { type RefObject, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "./i18n.tsx";

export function SelectionQuote({
  scope,
  quote,
}: {
  scope: RefObject<HTMLDivElement | null>;
  quote: (text: string) => void;
}) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<{ text: string; x: number; y: number }>();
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
        quote(selected.text);
        window.getSelection()?.removeAllRanges();
        setSelected(undefined);
      }}
    >
      <Quote /> {t("Quote")}
    </button>,
    document.body,
  );
}
