import { Ellipsis, type LucideIcon } from "lucide-react";
import {
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useState,
} from "react";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { type PickerAnchor, usePickerPopover } from "./picker-popover.ts";
import { nextSelectIndex } from "./select-core.ts";

export type MenuAction = {
  readonly label: LocaleKey;
  readonly text?: string;
  readonly icon: ReactNode;
  readonly disabled?: boolean;
  readonly run: () => void;
};

type MenuGroups = readonly (readonly MenuAction[])[];

function useMenu<Anchor extends PickerAnchor>(align: "start" | "end") {
  const { t } = useI18n();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover<
    HTMLDivElement,
    Anchor
  >("down", "content", undefined, align);
  const items = () =>
    Array.from(popover.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []);
  const focusFirst = useEffectEvent(() => items()[0]?.focus());
  useLayoutEffect(() => {
    if (open) focusFirst();
  }, [open]);
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const rows = items();
    const next = nextSelectIndex(event.key, rows.indexOf(event.target as HTMLElement), rows.length);
    if (next === undefined) return;
    event.preventDefault();
    rows[next]?.focus();
  }
  const footerId = useId();
  const panel = (label: string, groups: MenuGroups, footer?: ReactNode) =>
    open && (
      <div
        ref={popover}
        popover="manual"
        role="menu"
        className="picker-surface picker-popover action-menu"
        style={position}
        aria-label={label}
        aria-describedby={footer ? footerId : undefined}
        onKeyDown={onKeyDown}
      >
        {groups
          .filter((group) => group.length)
          .map((group, index) => (
            <Fragment key={group[0]?.label}>
              {index > 0 && <hr />}
              {group.map((item) => (
                <button
                  key={`${item.label}:${item.text ?? ""}`}
                  type="button"
                  role="menuitem"
                  className="picker-row"
                  disabled={item.disabled}
                  onClick={() => {
                    close(true);
                    item.run();
                  }}
                >
                  {item.icon}
                  <span className="truncate">{item.text ?? t(item.label)}</span>
                </button>
              ))}
            </Fragment>
          ))}
        {footer && (
          <div role="presentation" id={footerId} data-find-skip>
            {footer}
          </div>
        )}
      </div>
    );
  return { open, setOpen, trigger, panel };
}

export function ActionMenu({
  label,
  className = "",
  icon: Trigger = Ellipsis,
  align = "end",
  disabled,
  groups,
  footer,
}: {
  label: string;
  className?: string;
  icon?: LucideIcon;
  align?: "start" | "end";
  disabled?: boolean;
  groups: MenuGroups;
  footer?: ReactNode;
}) {
  const { open, setOpen, trigger, panel } = useMenu<HTMLButtonElement>(align);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`icon ${className}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        <Trigger />
      </button>
      {panel(label, groups, footer)}
    </>
  );
}

function focusedElement() {
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  return focused instanceof HTMLElement ? focused : undefined;
}

export function useContextMenu() {
  const { setOpen, trigger, panel } = useMenu<PickerAnchor>("start");
  const [shown, setShown] = useState<{ label: string; groups: MenuGroups }>();
  function show(
    event: { clientX: number; clientY: number; preventDefault: () => void },
    label: string,
    groups: MenuGroups,
  ) {
    event.preventDefault();
    const { clientX, clientY } = event;
    const focused = focusedElement();
    trigger.current = {
      getBoundingClientRect: () => new DOMRect(clientX, clientY, 0, 0),
      contains: () => false,
      focus: (options) => focused?.focus(options),
    };
    setShown({ label, groups });
    setOpen(true);
  }
  return { show, menu: shown && panel(shown.label, shown.groups) };
}
