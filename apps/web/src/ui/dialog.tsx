import { TriangleAlert, X } from "lucide-react";
import { type ReactNode, useId, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { IconButton } from "./button.tsx";
import { useUiLabels } from "./labels.ts";

export type DialogProps = {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  width?: "sm" | "md" | "lg";
  className?: string;
  danger?: boolean;
  initialFocusRef?: { readonly current: HTMLElement | null };
};

function outside(dialog: HTMLDialogElement, x: number, y: number) {
  const rect = dialog.getBoundingClientRect();
  return x < rect.left || x > rect.right || y < rect.top || y > rect.bottom;
}

let handoffTrigger: HTMLElement | null = null;

export function Dialog({
  open,
  onClose,
  title,
  children,
  footer,
  width = "md",
  className = "",
  danger = false,
  initialFocusRef,
}: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const backdrop = useRef(false);
  const heading = useId();
  const labels = useUiLabels();
  useLayoutEffect(() => {
    const node = ref.current;
    if (!open || !node) return;
    const active = document.activeElement;
    const usable =
      active instanceof HTMLElement &&
      active !== document.body &&
      !active.closest("dialog:not([open])");
    const trigger = usable ? active : handoffTrigger?.isConnected ? handoffTrigger : null;
    node.showModal();
    const initial = initialFocusRef?.current;
    if (initial && !initial.matches(":disabled")) initial.focus({ preventScroll: true });

    return () => {
      node.close();
      if (trigger && trigger !== document.body) {
        handoffTrigger = trigger;
        queueMicrotask(() => {
          handoffTrigger = null;
        });
      }
      queueMicrotask(() => {
        const current = document.activeElement;
        if (
          (current === document.body || (current instanceof Node && node.contains(current))) &&
          trigger &&
          trigger !== document.body &&
          trigger.isConnected &&
          !trigger.closest("dialog:not([open])")
        ) {
          trigger.focus({ preventScroll: true });
        }
      });
    };
  }, [open, initialFocusRef]);

  if (!open) return null;
  return createPortal(
    <dialog
      ref={ref}
      className={`ui-dialog ${className}`}
      data-width={width}
      data-danger={danger}
      aria-labelledby={heading}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Tab" || event.defaultPrevented) return;
        const elements = Array.from(
          event.currentTarget.querySelectorAll<HTMLElement>(
            "button, a[href], input, select, textarea, summary, [tabindex], [contenteditable=true]",
          ),
        ).filter(
          (el) => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length,
        );
        const start = elements[0];
        const end = elements.at(-1);
        if (event.target === (event.shiftKey ? start : end)) {
          event.preventDefault();
          (event.shiftKey ? end : start)?.focus();
        }
      }}
      onPointerDown={(event) => {
        backdrop.current =
          event.target === event.currentTarget &&
          outside(event.currentTarget, event.clientX, event.clientY);
      }}
      onClick={(event) => {
        if (
          backdrop.current &&
          event.target === event.currentTarget &&
          outside(event.currentTarget, event.clientX, event.clientY)
        )
          onClose();
        backdrop.current = false;
      }}
    >
      <header className="ui-dialog-header">
        <h2 id={heading}>
          {danger && <TriangleAlert size={18} className="ui-dialog-warning" aria-hidden="true" />}
          {title}
        </h2>
        <IconButton aria-label={labels.close} onClick={onClose}>
          <X size={16} />
        </IconButton>
      </header>
      <div className="ui-dialog-body">{children}</div>
      {footer && <footer className="ui-dialog-footer">{footer}</footer>}
    </dialog>,
    document.body,
  );
}
