import {
  type CSSProperties,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import {
  type ComputedPopoverPosition,
  computePopoverPosition,
  type PopoverAlign,
  type PopoverPlacement,
} from "./floating.ts";
import { SHORTCUT_PRIORITY, useShortcutLayer } from "./shortcut-stack.ts";

export type UseFloatingPopoverOptions = {
  readonly id: string;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly triggerRef: RefObject<HTMLElement | null>;
  readonly popoverRef: RefObject<HTMLElement | null>;
  readonly rootRef?: RefObject<HTMLElement | null>;
  readonly placement: PopoverPlacement;
  readonly align: PopoverAlign;
  readonly desiredWidth: number;
  readonly maxWidth?: number;
  readonly estimatedHeight: number;
  readonly offset?: number;
  readonly margin?: number;
  readonly shortcutPriority?: number;
};

export type UseFloatingPopoverResult = {
  readonly position: ComputedPopoverPosition | undefined;
  readonly popoverStyle: CSSProperties | undefined;
  readonly updatePosition: () => void;
  readonly restoreTriggerFocus: () => void;
};

export function useFloatingPopover({
  id,
  open,
  onClose,
  triggerRef,
  popoverRef,
  rootRef,
  placement,
  align,
  desiredWidth,
  maxWidth,
  estimatedHeight,
  offset,
  margin,
  shortcutPriority = SHORTCUT_PRIORITY.MODAL,
}: UseFloatingPopoverOptions): UseFloatingPopoverResult {
  const [position, setPosition] = useState<ComputedPopoverPosition | undefined>(undefined);

  const restoreTriggerFocus = useCallback(() => {
    window.requestAnimationFrame(() => triggerRef.current?.focus());
  }, [triggerRef]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    if (rect.bottom <= 0 || rect.top >= window.innerHeight) {
      onClose();
      return;
    }
    const rawWidth = Math.max(desiredWidth, Math.round(rect.width));
    const popoverWidth = maxWidth !== undefined ? Math.min(maxWidth, rawWidth) : rawWidth;
    setPosition(
      computePopoverPosition({
        anchor: rect,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        preferredPlacement: placement,
        preferredAlign: align,
        popoverWidth,
        estimatedHeight,
        ...(offset !== undefined ? { offset } : {}),
        ...(margin !== undefined ? { margin } : {}),
      }),
    );
  }, [
    triggerRef,
    onClose,
    desiredWidth,
    maxWidth,
    placement,
    align,
    estimatedHeight,
    offset,
    margin,
  ]);

  useLayoutEffect(() => {
    if (!open) {
      setPosition(undefined);
      return;
    }
    updatePosition();
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && popoverRef.current?.contains(target)) {
        return;
      }
      updatePosition();
    };
    window.addEventListener("resize", updatePosition, { passive: true });
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [open, updatePosition, popoverRef]);

  useShortcutLayer({
    id,
    active: open,
    priority: shortcutPriority,
    onKeyDown: (event) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      onClose();
      restoreTriggerFocus();
      return true;
    },
  });

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      const inAnchor = rootRef?.current?.contains(target) || triggerRef.current?.contains(target);
      if (inAnchor || popoverRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [open, onClose, rootRef, triggerRef, popoverRef]);

  const popoverStyle = useMemo<CSSProperties | undefined>(
    () =>
      position
        ? {
            left: position.left,
            width: position.width,
            maxHeight: position.maxHeight,
            ...(position.top !== undefined ? { top: position.top } : {}),
            ...(position.bottom !== undefined ? { bottom: position.bottom } : {}),
          }
        : undefined,
    [position],
  );

  return { position, popoverStyle, updatePosition, restoreTriggerFocus };
}
