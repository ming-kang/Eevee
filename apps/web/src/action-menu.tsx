import { Ellipsis, type LucideIcon } from "lucide-react";
import { Fragment, type KeyboardEvent, type ReactNode, useLayoutEffect } from "react";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { usePickerPopover } from "./picker-popover.ts";
import { nextSelectIndex } from "./select-core.ts";

export type MenuAction = {
  readonly label: LocaleKey;
  readonly text?: string;
  readonly icon: ReactNode;
  readonly disabled?: boolean;
  readonly run: () => void;
};

export function ActionMenu({
  label,
  className = "",
  icon: Trigger = Ellipsis,
  width = 208,
  groups,
}: {
  label: string;
  className?: string;
  icon?: LucideIcon;
  width?: number;
  groups: readonly (readonly MenuAction[])[];
}) {
  const { t } = useI18n();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover(
    "down",
    width,
    width,
    "end",
  );
  const items = () =>
    Array.from(popover.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: focus moves only when the menu opens.
  useLayoutEffect(() => {
    if (open) items()[0]?.focus();
  }, [open]);
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const rows = items();
    const next = nextSelectIndex(event.key, rows.indexOf(event.target as HTMLElement), rows.length);
    if (next === undefined) return;
    event.preventDefault();
    rows[next]?.focus();
  }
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
        onClick={() => setOpen(!open)}
      >
        <Trigger />
      </button>
      {open && (
        <div
          ref={popover}
          popover="manual"
          role="menu"
          className="picker-surface picker-popover action-menu"
          style={position}
          aria-label={label}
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
        </div>
      )}
    </>
  );
}
