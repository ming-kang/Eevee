import { type CSSProperties, useLayoutEffect, useRef, useState } from "react";

export function usePickerPopover<Panel extends HTMLElement = HTMLDivElement>(
  placement: "up" | "down",
  preferredWidth: number | "trigger",
  minWidth = 180,
  align: "start" | "center" = "start",
) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<CSSProperties>({});
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<Panel>(null);
  function close(restoreFocus = false) {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    const panel = popover.current;
    const button = trigger.current;
    if (!open || !panel || !button) return;
    function place() {
      if (!button) return;
      const rect = button.getBoundingClientRect();
      const viewport = document.documentElement;
      const desired =
        preferredWidth === "trigger" ? Math.max(rect.width, minWidth) : preferredWidth;
      const width = Math.min(desired, viewport.clientWidth - 16);
      const desiredLeft = align === "center" ? rect.left + rect.width / 2 - width / 2 : rect.left;
      const left = Math.max(8, Math.min(desiredLeft, viewport.clientWidth - width - 8));
      const north = rect.top - 16;
      const south = viewport.clientHeight - rect.bottom - 16;
      const up = placement === "up" ? north >= Math.min(260, south) : south < Math.min(260, north);
      setPosition({
        left,
        width,
        maxHeight: up ? north : south,
        ...(up ? { bottom: viewport.clientHeight - rect.top + 8 } : { top: rect.bottom + 8 }),
      });
    }
    function dismiss(event: Event) {
      if (
        event.target instanceof Node &&
        !panel?.contains(event.target) &&
        !button?.contains(event.target)
      )
        setOpen(false);
    }
    place();
    panel.showPopover();
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      panel.hidePopover();
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, placement, preferredWidth, minWidth, align]);
  return { open, setOpen, close, position, trigger, popover };
}
