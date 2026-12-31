import type { KeyboardEvent, ReactNode } from "react";

export type SegmentOption<T extends string> = {
  value: T;
  label: ReactNode;
  ariaLabel?: string;
  count?: number;
  badge?: ReactNode;
  controls?: string;
  id?: string;
};

export type SegmentedControlProps<T extends string> = {
  label: string;
  value: T;
  options: readonly SegmentOption<T>[];
  onChange: (value: T) => void;
  semantics?: "tabs" | "group";
  size?: "sm";
  disabled?: boolean;
  className?: string;
};

export function SegmentedControl<T extends string>({
  label,
  value,
  options,
  onChange,
  semantics = "group",
  disabled = false,
  className = "",
}: SegmentedControlProps<T>) {
  const tabs = semantics === "tabs";
  const active = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  );
  function move(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (disabled) return;
    let target: number;
    switch (event.key) {
      case "Home":
        target = 0;
        break;
      case "End":
        target = options.length - 1;
        break;
      case "ArrowLeft":
        target = (index + options.length - 1) % options.length;
        break;
      case "ArrowRight":
        target = (index + 1) % options.length;
        break;
      default:
        return;
    }
    const option = options[target];
    if (!option || event.altKey || event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    event.currentTarget.parentElement?.querySelectorAll("button")[target]?.focus();
    if (value !== option.value) onChange(option.value);
  }
  return (
    <div
      {...{ role: tabs ? "tablist" : "group", "aria-label": label }}
      className={`ui-segments ${className}`}
    >
      {options.map((option, index) => {
        const selected = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            id={option.id}
            aria-controls={option.controls}
            aria-label={option.ariaLabel}
            disabled={disabled}
            {...(tabs ? { role: "tab", "aria-selected": selected } : { "aria-pressed": selected })}
            tabIndex={index === active ? 0 : -1}
            onKeyDown={(event) => move(event, index)}
            onClick={() => onChange(option.value)}
          >
            <span>{option.label}</span>
            {option.count !== undefined && <span className="ui-count">{option.count}</span>}
            {option.badge}
          </button>
        );
      })}
    </div>
  );
}
