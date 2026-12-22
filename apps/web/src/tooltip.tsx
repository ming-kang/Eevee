import { useEffect, useLayoutEffect, useRef, useState } from "react";

const DELAY_MS = 450;
const GAP_PX = 6;
const EDGE_PX = 8;
const MOVES_FOCUS = new Set([
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
]);

const iconControl = (target: EventTarget | null) => {
  const control =
    target instanceof Element
      ? target.closest<HTMLElement>(":is(button, a)[title][aria-label]")
      : null;
  return control && !control.textContent?.trim() ? control : undefined;
};

export function TooltipHost() {
  const [shown, setShown] = useState<{ control: HTMLElement; text: string }>();
  const tip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current: { control: HTMLElement; text: string } | undefined;
    const hide = () => {
      clearTimeout(timer);
      if (current && !current.control.hasAttribute("title")) current.control.title = current.text;
      current = undefined;
      setShown(undefined);
    };
    const show = (target: EventTarget | null) => {
      const control = iconControl(target);
      if (!control || control === current?.control) return;
      hide();
      timer = setTimeout(() => {
        if (!control.isConnected || !control.title) return;
        current = { control, text: control.title };
        control.removeAttribute("title");
        setShown(current);
      }, DELAY_MS);
    };
    const over = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      if (current && !current.control.contains(event.target as Node)) hide();
      show(event.target);
    };
    const out = (event: PointerEvent) => {
      if (iconControl(event.target) || current?.control.contains(event.target as Node)) {
        const next = event.relatedTarget;
        if (!(next instanceof Node && current?.control.contains(next))) hide();
      }
    };
    let moving = false;
    const key = (event: KeyboardEvent) => {
      moving = event.type === "keydown" && MOVES_FOCUS.has(event.key);
    };
    const focus = ({ target }: FocusEvent) => {
      if (moving) show(target);
    };
    const listen = { capture: true, passive: true };
    document.addEventListener("pointerover", over, listen);
    document.addEventListener("pointerout", out, listen);
    document.addEventListener("focusin", focus, listen);
    document.addEventListener("keydown", key, listen);
    document.addEventListener("keyup", key, listen);
    const ends = ["focusout", "pointerdown", "keydown", "scroll", "blur"] as const;
    for (const end of ends) window.addEventListener(end, hide, listen);
    return () => {
      hide();
      document.removeEventListener("pointerover", over, listen);
      document.removeEventListener("pointerout", out, listen);
      document.removeEventListener("focusin", focus, listen);
      document.removeEventListener("keydown", key, listen);
      document.removeEventListener("keyup", key, listen);
      for (const end of ends) window.removeEventListener(end, hide, listen);
    };
  }, []);
  useLayoutEffect(() => {
    const node = tip.current;
    if (!node || !shown) return;
    node.showPopover?.();
    const box = shown.control.getBoundingClientRect();
    const { width, height } = node.getBoundingClientRect();
    const below = box.bottom + GAP_PX;
    const left = box.left + (box.width - width) / 2;
    node.style.left = `${Math.max(EDGE_PX, Math.min(innerWidth - width - EDGE_PX, left))}px`;
    node.style.top = `${below + height > innerHeight - EDGE_PX ? box.top - height - GAP_PX : below}px`;
  }, [shown]);
  return (
    shown && (
      <div ref={tip} className="tooltip" popover="manual" aria-hidden="true">
        {shown.text}
      </div>
    )
  );
}
