import { isCurrency } from "@eevee/genui";
import { Minus, Plus } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../i18n.tsx";
import { Select as EeveeSelect } from "../select.tsx";
import { segmentsFit } from "./format.ts";
import type { GenuiProps } from "./props.ts";
import { useFormat } from "./use-format.ts";

export const Button = ({
  variant = "secondary",
  onClick,
  disabled,
  children,
}: GenuiProps<"Button">) => (
  <button
    type="button"
    className={`${variant === "primary" ? "primary" : "button"} genui-button`}
    onClick={() => onClick(undefined)}
    disabled={disabled}
  >
    {children}
  </button>
);

export function Select({ label, value, onChange, options }: GenuiProps<"Select">) {
  const { t } = useI18n();
  const id = useId();
  const field = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ width: 0, size: 13 });
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    const update = () =>
      setRoom({
        width: element.clientWidth,
        size: Number.parseFloat(getComputedStyle(element).fontSize),
      });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const choices = options.map((option) =>
    typeof option === "object" ? option : { value: option, label: String(option) },
  );
  const picked = choices.findIndex((choice) => choice.value === value);
  const segments = segmentsFit(
    choices.map((choice) => choice.label),
    room,
  );
  return (
    <div className="genui-field genui-select" ref={field}>
      <span id={id} className="genui-label">
        {label}
      </span>
      {segments ? (
        <fieldset className="segments genui-segments" aria-labelledby={id}>
          {choices.map((choice, index) => (
            <button
              key={`${typeof choice.value} ${choice.value}`}
              type="button"
              className="tab"
              aria-pressed={index === picked}
              onClick={() => onChange(choice.value)}
            >
              {choice.label}
            </button>
          ))}
        </fieldset>
      ) : (
        <EeveeSelect
          variant="compact"
          options={choices.map((choice, index) => ({ value: String(index), label: choice.label }))}
          value={picked < 0 ? "" : String(picked)}
          placeholder={t("Choose…")}
          onChange={(index) => {
            const choice = choices[Number(index)];
            if (choice) onChange(choice.value);
          }}
          ariaLabelledBy={id}
          searchable={choices.length > 12}
        />
      )}
    </div>
  );
}

export function Slider({
  label,
  value,
  onChange,
  min = 0,
  max = 100,
  step = 1,
  unit,
}: GenuiProps<"Slider">) {
  const id = useId();
  const { quantity } = useFormat();
  const shown = quantity(value, unit);
  const share = Math.max(0, Math.min(1, (value - min) / (max - min || 1)));
  return (
    <div className="genui-field">
      <div className="genui-field-head">
        <label htmlFor={id}>{label}</label>
        <output htmlFor={id}>{shown}</output>
      </div>
      <input
        id={id}
        type="range"
        className="genui-slider"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-valuetext={shown}
        style={{ "--share": share } as Record<string, number>}
        onChange={(event) => onChange(Number(event.currentTarget.value))}
      />
    </div>
  );
}

export function NumberInput({
  label,
  value,
  onChange,
  min = Number.NEGATIVE_INFINITY,
  max = Number.POSITIVE_INFINITY,
  step = 1,
  unit,
}: GenuiProps<"Number">) {
  const { t } = useI18n();
  const id = useId();
  const { quantity } = useFormat();
  const [draft, setDraft] = useState<string>();
  function commit(next: number) {
    setDraft(undefined);
    if (Number.isFinite(next)) onChange(Math.min(max, Math.max(min, Number(next.toFixed(6)))));
  }
  const suffix = unit && <span aria-hidden="true">{unit}</span>;
  return (
    <div className="genui-field">
      <label className="genui-label" htmlFor={id}>
        {label}
      </label>
      <div className="genui-number">
        <button
          type="button"
          tabIndex={-1}
          aria-label={t("Decrease {name}", { name: label })}
          disabled={value <= min}
          onClick={() => commit(value - step)}
        >
          <Minus />
        </button>
        {isCurrency(unit) && suffix}
        <input
          id={id}
          inputMode="decimal"
          role="spinbutton"
          autoComplete="off"
          aria-valuenow={value}
          aria-valuetext={quantity(value, unit)}
          aria-valuemin={Number.isFinite(min) ? min : undefined}
          aria-valuemax={Number.isFinite(max) ? max : undefined}
          value={draft ?? value}
          style={{ width: `${Math.max(3, String(draft ?? value).length + 1)}ch` }}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={() => draft !== undefined && commit(draft.trim() ? Number(draft) : Number.NaN)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
            const way = event.key === "ArrowUp" ? 1 : event.key === "ArrowDown" ? -1 : 0;
            if (!way) return;
            event.preventDefault();
            commit(value + way * step);
          }}
        />
        {!isCurrency(unit) && suffix}
        <button
          type="button"
          tabIndex={-1}
          aria-label={t("Increase {name}", { name: label })}
          disabled={value >= max}
          onClick={() => commit(value + step)}
        >
          <Plus />
        </button>
      </div>
    </div>
  );
}

export const Checkbox = ({ label, checked, onChange }: GenuiProps<"Checkbox">) => (
  <label className="genui-check">
    <input
      type="checkbox"
      checked={checked}
      onChange={(event) => onChange(event.currentTarget.checked)}
    />
    <span>{label}</span>
  </label>
);

export function Input({ label, value, onChange, placeholder }: GenuiProps<"Input">) {
  const id = useId();
  return (
    <div className="genui-field">
      <label className="genui-label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        className="genui-input"
        type="text"
        autoComplete="off"
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </div>
  );
}
