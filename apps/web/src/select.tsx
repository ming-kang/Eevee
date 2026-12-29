import { Check, ChevronDown, Search } from "lucide-react";
import { type KeyboardEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "./i18n.tsx";
import { MatchedText } from "./matched-text.tsx";
import { pointedPickerRow, usePickerPopover } from "./picker-popover.ts";
import { filterSelectOptions, nextSelectIndex, type SelectOption } from "./select-core.ts";

export function Select<T extends string>({
  options,
  value,
  onChange,
  placeholder,
  ariaLabel,
  ariaLabelledBy,
  id,
  disabled,
  searchable = false,
  searchPlaceholder,
  placement = "down",
  variant = "inline",
  className,
  minWidth = 180,
}: {
  options: readonly SelectOption<T>[];
  value: T;
  onChange: (value: T) => void;
  placeholder?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  id?: string;
  disabled?: boolean;
  searchable?: boolean;
  searchPlaceholder?: string;
  placement?: "up" | "down";
  variant?: "inline" | "field" | "compact";
  className?: string;
  minWidth?: number;
}) {
  const { t } = useI18n();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover(
    placement,
    "trigger",
    minWidth,
  );
  const listboxId = useId();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const visible = searchable ? filterSelectOptions(options, query) : options;
  const selected = options.find((option) => option.value === value);
  const displayLabel = selected?.label ?? placeholder ?? value;
  const isPlaceholder =
    (!selected && placeholder !== undefined) ||
    (selected !== undefined && selected.value === "" && placeholder !== undefined);

  useLayoutEffect(() => {
    if (!open) return;
    if (searchable) {
      searchRef.current?.focus({ preventScroll: true });
      return;
    }
    const panel = popover.current;
    (
      panel?.querySelector<HTMLButtonElement>('[aria-selected="true"]') ??
      panel?.querySelector<HTMLButtonElement>("[data-select-row]")
    )?.focus();
  }, [open, searchable, popover]);

  function choose(next: T) {
    close(true);
    if (next !== value) onChange(next);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (
      !(event.target instanceof HTMLElement) ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229
    )
      return;
    const isSearch = event.target === searchRef.current;
    if (isSearch && (event.key === "Home" || event.key === "End")) return;
    const target = isSearch ? pointedPickerRow(event.currentTarget) : event.target;
    const current = Number(target?.dataset.selectRow ?? -1);
    if (isSearch && event.key === "Enter") {
      event.preventDefault();
      const next = visible[Math.max(0, current)];
      if (next) choose(next.value);
      return;
    }
    const next = nextSelectIndex(event.key, current, visible.length);
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    popover.current?.querySelector<HTMLButtonElement>(`[data-select-row="${next}"]`)?.focus();
  }

  const triggerClass = [
    "button picker-trigger select-trigger",
    variant === "field"
      ? "select-trigger-field"
      : variant === "compact"
        ? "select-trigger-compact"
        : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <>
      <button
        type="button"
        id={id}
        className={triggerClass}
        ref={trigger}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        disabled={disabled}
        title={selected?.title ?? displayLabel}
        onClick={() => {
          if (disabled) return;
          setQuery("");
          setOpen(!open);
        }}
      >
        <span className={isPlaceholder ? "truncate text-subtle" : "truncate"}>{displayLabel}</span>
        <ChevronDown />
      </button>
      {open && (
        <div
          popover="manual"
          className="picker-surface picker-popover select-popover"
          ref={popover}
          id={listboxId}
          role="dialog"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          style={position}
          onKeyDown={onKeyDown}
        >
          {searchable && (
            <div className="model-search">
              <Search aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                aria-label={searchPlaceholder ?? t("Search…")}
                placeholder={searchPlaceholder ?? t("Search…")}
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
              />
            </div>
          )}
          <div
            className="picker-scroll scroll"
            role="listbox"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
          >
            {visible.map((option, index) => {
              const active = option.value === value;
              return (
                <button
                  type="button"
                  role="option"
                  key={option.value}
                  data-select-row={index}
                  className="picker-row select-option"
                  aria-selected={active}
                  title={option.title ?? option.label}
                  onClick={() => choose(option.value)}
                >
                  <span className="picker-check">{active && <Check />}</span>
                  <span className="truncate grow">
                    <MatchedText text={option.label} query={query} />
                  </span>
                  {option.hint && <span className="select-hint truncate">{option.hint}</span>}
                </button>
              );
            })}
            {!visible.length && <div className="picker-group">{t("No matches found")}</div>}
          </div>
        </div>
      )}
    </>
  );
}
