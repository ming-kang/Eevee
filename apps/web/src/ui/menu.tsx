import { Check, Ellipsis } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { type ButtonProps, IconButton } from "./button.tsx";
import { useUiLabels } from "./labels.ts";

export type MenuItem =
  | {
      id?: string;
      label: string;
      icon?: ReactNode;
      current?: boolean;
      checked?: boolean;
      danger?: boolean;
      disabled?: boolean;
      onSelect: () => void;
    }
  | "separator";
export type MenuProps = {
  label?: string;
  heading?: ReactNode;
  items: readonly MenuItem[];
  children?: ReactNode;
  size?: ButtonProps["size"];
  variant?: ButtonProps["variant"];
  tabIndex?: number;
  className?: string;
  menuClassName?: string;
};

export function MenuButton({
  label,
  heading,
  items,
  children,
  size,
  variant,
  tabIndex,
  className,
  menuClassName,
}: MenuProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const last = useRef(false);
  const [open, setOpen] = useState(false);
  const id = useId();
  const headingId = heading == null || typeof heading === "boolean" ? undefined : `${id}-heading`;
  const labels = useUiLabels();
  const name = label ?? labels.actions;
  let separator = 0;

  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    const menu = popup.current;
    const button = trigger.current;
    if (!open || !menu || !button) return;
    function place() {
      if (!button || !menu) return;
      const rect = button.getBoundingClientRect();
      const above = rect.top - menu.offsetHeight - 6;
      const below = rect.bottom + 6;
      const y = below + menu.offsetHeight > innerHeight - 8 && above >= 8 ? above : below;
      menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
      const x = Math.min(rect.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8);
      menu.style.left = `${Math.max(8, x)}px`;
    }
    function dismiss(event: Event) {
      if (
        event.target instanceof Node &&
        !menu?.contains(event.target) &&
        !button?.contains(event.target)
      )
        setOpen(false);
    }
    place();
    const options = menu.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:enabled');
    (options[last.current ? options.length - 1 : 0] ?? menu).focus({ preventScroll: true });
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  function handleKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented) return;
    if (event.key === "Tab") {
      close();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    const options = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:enabled'),
    );
    const current = document.activeElement;
    const index = current instanceof HTMLButtonElement ? options.indexOf(current) : -1;
    const length = options.length;
    let next: number;
    switch (event.key) {
      case "Home":
        next = 0;
        break;
      case "End":
        next = length - 1;
        break;
      case "ArrowUp":
        next = (index + length - 1) % length;
        break;
      case "ArrowDown":
        next = (index + 1) % length;
        break;
      default:
        return;
    }
    event.preventDefault();
    options[next]?.focus();
  }

  return (
    <>
      <IconButton
        ref={trigger}
        tabIndex={tabIndex}
        aria-label={name}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        className={className}
        variant={variant}
        size={size}
        onClick={() => {
          last.current = false;
          setOpen(!open);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            last.current = event.key === "ArrowUp";
            setOpen(true);
          }
        }}
      >
        {children ?? <Ellipsis size={16} />}
      </IconButton>
      {open &&
        createPortal(
          <div
            id={id}
            ref={popup}
            role="menu"
            aria-label={name}
            aria-describedby={headingId}
            tabIndex={-1}
            className={menuClassName ? `ui-menu ${menuClassName}` : "ui-menu"}
            onKeyDown={handleKeys}
          >
            {headingId && (
              <div className="ui-menu-heading" id={headingId}>
                {heading}
              </div>
            )}
            {items.map((item) =>
              item === "separator" ? (
                <hr key={`separator-${++separator}`} />
              ) : (
                <button
                  key={item.id ?? item.label}
                  title={item.label}
                  aria-current={item.current || undefined}
                  type="button"
                  {...(item.checked === undefined
                    ? { role: "menuitem" }
                    : { role: "menuitemcheckbox", "aria-checked": item.checked })}
                  tabIndex={-1}
                  disabled={item.disabled}
                  data-danger={item.danger}
                  onClick={() => {
                    close();
                    item.onSelect();
                  }}
                >
                  {item.icon}
                  <span>{item.label}</span>
                  {(item.current || (item.checked === true && !item.icon)) && (
                    <Check className="ui-menu-check" size={15} aria-hidden="true" />
                  )}
                </button>
              ),
            )}
          </div>,
          trigger.current?.closest("dialog") ?? document.body,
        )}
    </>
  );
}
export { MenuButton as Menu };
