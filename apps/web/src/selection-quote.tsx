import { FileText } from "lucide-react";
import {
  createContext,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { composedSelectionRange, holdPassagePosition } from "./document-quote.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import {
  type Annotation,
  type DisplayAnchor,
  QUOTE_INTENTS,
  type Quote,
  type QuoteAnchor,
  type QuoteIntent,
  quoteAnchorLabel,
} from "./quote.ts";

const EDGE_PX = 8;
const TOUCH_SETTLE_MS = 300;

export type SelectionChoice = (intent?: QuoteIntent) => void;
export const SelectionTarget = createContext<RefObject<SelectionChoice | undefined> | undefined>(
  undefined,
);

type Preview = {
  item: Annotation;
  choose: SelectionChoice;
};
const PreviewContext = createContext<Preview | undefined>(undefined);
const OfferContext = createContext<Dispatch<SetStateAction<Preview | undefined>> | undefined>(
  undefined,
);

export function SelectionProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  const [preview, offer] = useState<Preview>();
  return (
    <OfferContext value={enabled ? offer : undefined}>
      <PreviewContext value={enabled ? preview : undefined}>{children}</PreviewContext>
    </OfferContext>
  );
}

export const useSelectionPreview = () => useContext(PreviewContext);

export function useSelectionOffer(item: Annotation | undefined, choose: SelectionChoice) {
  const offer = useContext(OfferContext);
  const target = useContext(SelectionTarget);
  useEscapeLayer(!!item, choose);
  useLayoutEffect(() => {
    if (!item) return;
    const preview = { item, choose };
    if (target) target.current = choose;
    offer?.(preview);
    return () => {
      if (target?.current === choose) target.current = undefined;
      offer?.((current) => (current === preview ? undefined : current));
    };
  }, [offer, target, item, choose]);
  return !!offer;
}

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
  const [selected, setSelected] = useState<{
    item: Annotation;
    range: Range;
    x: number;
    y: number;
  }>();
  const describe = useEffectEvent((range: Range, text: string) => {
    const picked = format ? format(range, text) : { text };
    const excerpt = picked?.text.trim();
    return excerpt ? { excerpt, source: picked?.source } : undefined;
  });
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
      const item = describe(range, text);
      if (!item) return clearSelection();
      hasSelection.current = true;
      setSelected({
        item,
        range,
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
      if (docked) {
        clearSelection();
        settling = setTimeout(update, TOUCH_SETTLE_MS);
      } else if (pressed) clearSelection();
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
  const choose = useCallback(
    (intent?: QuoteIntent) => {
      if (!selected) return;
      const { excerpt, source } = selected.item;
      if (intent === "ask") holdPassagePosition(selected.range);
      if (intent && excerpt) quote(excerpt, source, intent);
      window.getSelection()?.removeAllRanges();
      hasSelection.current = false;
      setSelected(undefined);
    },
    [selected, quote],
  );
  const offered = useSelectionOffer(selected?.item, choose);
  useLayoutEffect(() => {
    const node = bar.current;
    if (!node || !selected || docked || offered) return;
    const reach = node.offsetWidth / 2 + EDGE_PX;
    node.style.left = `${Math.max(reach, Math.min(window.innerWidth - reach, selected.x))}px`;
  }, [selected, docked, offered]);
  if (!selected || offered) return null;
  const { y } = selected;
  return createPortal(
    <div
      ref={bar}
      className="quote-selection"
      data-docked={docked || undefined}
      style={docked ? undefined : { top: y }}
    >
      {QUOTE_INTENTS.map(([intent, label]) => (
        <button
          key={intent}
          data-quote-selection={intent === "ask" || undefined}
          type="button"
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => choose(intent)}
        >
          {t(label)}
        </button>
      ))}
    </div>,
    document.body,
  );
}

export function QuoteAnchorLabel<T extends DisplayAnchor>({
  anchor,
  open,
}: {
  anchor: T;
  open?: (anchor: T) => void;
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
