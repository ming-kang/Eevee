import { FileText, MessageSquareText, Plus } from "lucide-react";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { composedSelectionRange } from "./document-quote.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import { type Quote, type QuoteAnchor, type QuoteIntent, quoteAnchorLabel } from "./quote.ts";

const EDGE_PX = 8;
const TOUCH_SETTLE_MS = 300;

export function SelectionQuote({
  scope,
  quote,
  format,
}: {
  scope: RefObject<HTMLElement | null>;
  quote: Quote;
  format?: (range: Range, text: string) => { text: string; source?: QuoteAnchor } | undefined;
}) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<{ text: string; range: Range; x: number; y: number }>();
  const hasSelection = useRef(false);
  const bar = useRef<HTMLDivElement>(null);
  const [docked] = useState(() => window.matchMedia("(pointer: coarse)").matches);
  useEffect(() => {
    let rafId: number | undefined;
    let settling: ReturnType<typeof setTimeout> | undefined;
    let pressed = false;

    function clearSelection() {
      if (hasSelection.current) {
        hasSelection.current = false;
        setSelected(undefined);
      }
    }

    function update() {
      rafId = undefined;
      const selection = window.getSelection();
      if (!selection) {
        clearSelection();
        return;
      }
      const panel = scope.current;
      if (!panel || panel.closest("[inert], [hidden]")) {
        clearSelection();
        return;
      }
      const range = composedSelectionRange(selection, panel);
      const text = (range?.toString() || selection.toString()).trim();
      if (!range || range.collapsed || !text) {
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
        x: rect.left + rect.width / 2,
        y: Math.max(bounds.top + 28, rect.top - 6),
      });
    }

    function scheduleUpdate() {
      if (!hasSelection.current && !window.getSelection()) return;
      if (rafId === undefined) rafId = requestAnimationFrame(update);
    }

    function selectionChanged() {
      clearTimeout(settling);
      if (docked) settling = setTimeout(update, TOUCH_SETTLE_MS);
      else if (pressed) clearSelection();
      else update();
    }

    function press({ target }: PointerEvent) {
      pressed = !(target instanceof Node && bar.current?.contains(target));
    }

    function release() {
      if (!pressed) return;
      pressed = false;
      scheduleUpdate();
    }

    document.addEventListener("selectionchange", selectionChanged);
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("pointerup", release, true);
    document.addEventListener("pointercancel", release, true);
    window.addEventListener("scroll", scheduleUpdate, { capture: true, passive: true });
    window.addEventListener("resize", scheduleUpdate, { passive: true });
    return () => {
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      clearTimeout(settling);
      document.removeEventListener("selectionchange", selectionChanged);
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("pointerup", release, true);
      document.removeEventListener("pointercancel", release, true);
      window.removeEventListener("scroll", scheduleUpdate, true);
      window.removeEventListener("resize", scheduleUpdate);
    };
  }, [scope, docked]);
  useLayoutEffect(() => {
    const node = bar.current;
    if (!node || !selected || docked) return;
    const reach = node.offsetWidth / 2 + EDGE_PX;
    node.style.left = `${Math.max(reach, Math.min(window.innerWidth - reach, selected.x))}px`;
  }, [selected, docked]);
  useEscapeLayer(!!selected, () => {
    hasSelection.current = false;
    setSelected(undefined);
  });
  if (!selected) return null;
  const { text, range, x, y } = selected;
  const choose = (intent: QuoteIntent) => {
    const item = format ? format(range, text) : { text };
    if (item) quote(item.text, item.source, { x, y }, intent);
    window.getSelection()?.removeAllRanges();
    hasSelection.current = false;
    setSelected(undefined);
  };
  return createPortal(
    <div
      ref={bar}
      className="quote-selection"
      data-docked={docked || undefined}
      style={docked ? undefined : { top: y }}
    >
      {(
        [
          ["ask", "Ask Router", MessageSquareText],
          ["draft", "Add to draft", Plus],
        ] as const
      ).map(([intent, label, Icon]) => (
        <button
          key={intent}
          type="button"
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => choose(intent)}
        >
          <Icon /> {t(label)}
        </button>
      ))}
    </div>,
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
  const content = (
    <>
      <FileText aria-hidden="true" />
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
