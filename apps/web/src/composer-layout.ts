import {
  type RefObject,
  useCallback,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

type ComposerLayout = {
  singleLineWidth: number;
  textWidth: number;
  hasNewline: boolean;
  hasExtras: boolean;
};

export function nextComposerExpanded(
  previous: boolean,
  { singleLineWidth, textWidth, hasNewline, hasExtras }: ComposerLayout,
) {
  if (hasNewline || hasExtras) return true;
  if (!textWidth) return false;
  const collapse = singleLineWidth * 0.88;
  return previous ? textWidth >= collapse : textWidth > Math.max(collapse, singleLineWidth - 8);
}

let canvas: CanvasRenderingContext2D | null | undefined;

function measureText(node: HTMLTextAreaElement, text: string) {
  if (canvas === undefined) canvas = document.createElement("canvas").getContext("2d");
  const style = getComputedStyle(node);
  if (!canvas) return text.length * Number.parseFloat(style.fontSize);
  canvas.font = style.font || `${style.fontSize} ${style.fontFamily}`;
  return canvas.measureText(text).width;
}

export function useComposerLayout(
  textarea: RefObject<HTMLTextAreaElement | null>,
  text: string,
  hasExtras: boolean,
) {
  const singleLine = useRef<HTMLSpanElement>(null);
  const [expanded, setExpanded] = useState(false);
  const measure = useCallback(() => {
    const node = textarea.current;
    const singleLineWidth = singleLine.current?.getBoundingClientRect().width;
    if (!node || !singleLineWidth) return;
    const hasNewline = text.includes("\n");
    const textWidth = text && !hasNewline && !hasExtras ? measureText(node, text) : 0;
    const next = nextComposerExpanded(expanded, {
      singleLineWidth,
      textWidth,
      hasNewline,
      hasExtras,
    });
    if (next !== expanded) setExpanded(next);
    if (!CSS.supports("field-sizing", "content")) {
      node.style.height = "";
      if (expanded) node.style.height = `${node.scrollHeight}px`;
    }
  }, [text, hasExtras, textarea, expanded]);
  useLayoutEffect(measure, [measure]);
  const remeasure = useEffectEvent(measure);
  useLayoutEffect(() => {
    const probe = singleLine.current;
    if (!probe) return;
    const observer = new ResizeObserver(remeasure);
    observer.observe(probe);
    document.fonts.addEventListener("loadingdone", remeasure);
    return () => {
      observer.disconnect();
      document.fonts.removeEventListener("loadingdone", remeasure);
    };
  }, []);
  return { expanded, singleLine };
}
