import { type CSSProperties, useLayoutEffect, useRef, useState } from "react";
import { useOverlay } from "./escape-stack.ts";

export type PickerAnchor = Pick<HTMLElement, "getBoundingClientRect" | "contains" | "focus">;

export function pointedPickerRow(panel: HTMLElement) {
  return panel.querySelector<HTMLElement>(".picker-row[data-pointed]");
}

export function pickerHorizontalPosition(
  preferredWidth: number | "trigger" | "content",
  rect: { left: number; width: number },
  measuredWidth: number,
  viewportWidth: number,
  minWidth: number,
  align: "start" | "center" | "end",
) {
  const desired =
    preferredWidth === "trigger"
      ? Math.max(rect.width, minWidth)
      : preferredWidth === "content"
        ? measuredWidth
        : preferredWidth;
  const width = Math.min(desired, viewportWidth - 16);
  const desiredLeft =
    rect.left + (rect.width - width) * (align === "center" ? 0.5 : align === "end" ? 1 : 0);
  const left = Math.max(8, Math.min(desiredLeft, viewportWidth - width - 8));
  return { left, width };
}

function followPointer(panel: HTMLElement) {
  const clear = () => pointedPickerRow(panel)?.removeAttribute("data-pointed");
  function point(event: PointerEvent) {
    if (event.pointerType === "touch" || event.buttons || !(event.target instanceof Element))
      return;
    const row = event.target.closest<HTMLElement>(".picker-row:not(:disabled)");
    if (!(document.activeElement instanceof HTMLInputElement)) {
      if (row && row !== document.activeElement) row.focus({ preventScroll: true });
      return;
    }
    const previous = pointedPickerRow(panel);
    if (row === previous) return;
    previous?.removeAttribute("data-pointed");
    row?.setAttribute("data-pointed", "");
  }
  panel.addEventListener("pointermove", point);
  panel.addEventListener("input", clear);
  panel.addEventListener("focusin", clear);
  return () => {
    panel.removeEventListener("pointermove", point);
    panel.removeEventListener("input", clear);
    panel.removeEventListener("focusin", clear);
  };
}

export function usePickerPopover<
  Panel extends HTMLElement = HTMLDivElement,
  Trigger extends PickerAnchor = HTMLButtonElement,
>(
  placement: "up" | "down",
  preferredWidth: number | "trigger" | "content",
  minWidth = 180,
  align: "start" | "center" | "end" = "start",
) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<CSSProperties>({});
  const trigger = useRef<Trigger>(null);
  const popover = useRef<Panel>(null);
  function close(restoreFocus = false) {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }
  useOverlay(open, () => close(true));
  useLayoutEffect(() => {
    const panel = popover.current;
    const button = trigger.current;
    if (!open || !panel || !button) return;
    let rafId: number | undefined;
    function place() {
      rafId = undefined;
      if (!button || !panel) return;
      const rect = button.getBoundingClientRect();
      const viewport = document.documentElement;
      const { left, width } = pickerHorizontalPosition(
        preferredWidth,
        rect,
        preferredWidth === "content" ? panel.getBoundingClientRect().width : 0,
        viewport.clientWidth,
        minWidth,
        align,
      );
      const north = rect.top - 16;
      const south = viewport.clientHeight - rect.bottom - 16;
      const up = placement === "up" ? north >= Math.min(260, south) : south < Math.min(260, north);
      const next: CSSProperties = {
        left,
        width: preferredWidth === "content" ? undefined : width,
        maxHeight: up ? north : south,
        ...(up ? { bottom: viewport.clientHeight - rect.top + 8 } : { top: rect.bottom + 8 }),
      };
      setPosition((previous) =>
        previous.left === next.left &&
        previous.width === next.width &&
        previous.maxHeight === next.maxHeight &&
        previous.top === next.top &&
        previous.bottom === next.bottom
          ? previous
          : next,
      );
    }
    function schedulePlace() {
      if (rafId === undefined) rafId = requestAnimationFrame(place);
    }
    function dismiss(event: Event) {
      if (
        event.target instanceof Node &&
        !panel?.contains(event.target) &&
        !button?.contains(event.target)
      )
        setOpen(false);
    }
    panel.showPopover();
    place();
    const resizeObserver =
      preferredWidth === "content" ? new ResizeObserver(schedulePlace) : undefined;
    resizeObserver?.observe(panel);
    const stopFollowing = followPointer(panel);
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss);
    window.addEventListener("resize", schedulePlace, { passive: true });
    window.addEventListener("scroll", schedulePlace, { capture: true, passive: true });
    return () => {
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      stopFollowing();
      panel.hidePopover();
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss);
      window.removeEventListener("resize", schedulePlace);
      window.removeEventListener("scroll", schedulePlace, true);
    };
  }, [open, placement, preferredWidth, minWidth, align]);
  return { open, setOpen, close, position, trigger, popover };
}
