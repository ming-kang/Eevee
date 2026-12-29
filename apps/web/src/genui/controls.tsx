import { isCurrency } from "@eevee/genui";
import { ChevronLeft, ChevronRight, Minus, Pause, Play, Plus } from "lucide-react";
import {
  type ChangeEvent,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useI18n } from "../i18n.tsx";
import { Select as EeveeSelect } from "../select.tsx";
import { segmentsFit } from "./format.ts";
import { inputNumber, moveNumber } from "./number-data.ts";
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
  valueText,
  onChange,
  min = 0,
  max = 100,
  step = 1,
  unit,
}: GenuiProps<"Slider">) {
  const id = useId();
  const { reading } = useFormat();
  const shown = valueText ?? reading(value, unit);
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

export function Steps({ label, index, count, interval, onChange }: GenuiProps<"Steps">) {
  const id = useId();
  const { t } = useI18n();
  const current = `${index + 1} / ${count}`;
  const last = count - 1;
  const [cursor, setCursor] = useState<number>();
  const playing = cursor !== undefined && cursor === index && index < last;
  const advance = useEffectEvent(() => {
    setCursor(index + 1);
    onChange(index + 1);
  });
  useEffect(() => {
    if (cursor === undefined) return;
    const pause = () => setCursor(undefined);
    if (!playing || !interval || document.hidden) return pause();
    const timer = window.setTimeout(advance, interval);
    document.addEventListener("visibilitychange", pause);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", pause);
    };
  }, [cursor, playing, interval]);
  function step(next: number) {
    setCursor(undefined);
    if (next >= 0 && next <= last) onChange(next);
  }
  return (
    <div className="genui-steps" data-playable={(!!interval && !!last) || undefined}>
      {interval && last > 0 && (
        <button
          type="button"
          aria-label={t(playing ? "Pause {name}" : "Play {name}", { name: label })}
          onClick={() => {
            if (playing) return setCursor(undefined);
            setCursor(index === last ? 0 : index);
            if (index === last) onChange(0);
          }}
        >
          {playing ? <Pause /> : <Play />}
        </button>
      )}
      <button
        type="button"
        aria-label={t("Previous step in {name}", { name: label })}
        aria-disabled={index === 0}
        onClick={() => step(index - 1)}
      >
        <ChevronLeft />
      </button>
      <div>
        <div className="genui-field-head">
          <label htmlFor={id}>{label}</label>
          <output htmlFor={id} aria-live={playing ? "off" : "polite"}>
            {current}
          </output>
        </div>
        <input
          className="genui-slider"
          type="range"
          id={id}
          aria-valuetext={current}
          min={1}
          max={count}
          step={1}
          value={index + 1}
          disabled={!last}
          style={{ "--share": last ? index / last : 1 } as Record<string, number>}
          onPointerDown={() => setCursor(undefined)}
          onChange={(event) => step(event.currentTarget.valueAsNumber - 1)}
        />
      </div>
      <button
        type="button"
        aria-label={t("Next step in {name}", { name: label })}
        aria-disabled={index === last}
        onClick={() => step(index + 1)}
      >
        <ChevronRight />
      </button>
    </div>
  );
}

export const DatePicker = (props: GenuiProps<"DatePicker">) => (
  <Picker {...props} type="date" min={props.min ?? "1000-01-01"} max={props.max ?? "9999-12-31"} />
);
export const TimePicker = (props: GenuiProps<"TimePicker">) => <Picker {...props} type="time" />;

function Picker({
  type,
  label,
  value,
  min,
  max,
  onChange,
}: GenuiProps<"DatePicker" | "TimePicker"> & { type: "date" | "time" }) {
  const id = useId();
  const [draft, setDraft] = useState<{ base: string; input: string }>();
  return (
    <div className="genui-field">
      <label className="genui-label" htmlFor={id}>
        {label}
      </label>
      <input
        className="genui-input genui-date"
        id={id}
        type={type}
        value={draft?.base === value ? draft.input : value}
        min={min}
        max={max}
        onBlur={() => setDraft(undefined)}
        onChange={({ currentTarget: input }) => {
          if (!input.value || !input.validity.valid) {
            setDraft({ base: value, input: input.value });
            return;
          }
          setDraft(undefined);
          onChange(type === "time" ? input.value.slice(0, 5) : input.value);
        }}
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
  const { reading } = useFormat();
  const [draft, setDraft] = useState<string>();
  const current = inputNumber(draft) ?? value;
  function commit(next: number) {
    setDraft(undefined);
    if (Number.isFinite(next)) onChange(Math.min(max, Math.max(min, next)));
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
          disabled={current <= min}
          onClick={() => commit(moveNumber(current, -step))}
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
          aria-valuetext={reading(value, unit)}
          aria-valuemin={Number.isFinite(min) ? min : undefined}
          aria-valuemax={Number.isFinite(max) ? max : undefined}
          value={draft ?? value}
          style={{ width: `${Math.max(3, String(draft ?? value).length + 1)}ch` }}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={() => draft !== undefined && commit(inputNumber(draft) ?? Number.NaN)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey)
              return;
            const { key } = event;
            if (key === "Enter") event.currentTarget.blur();
            else if (key === "Escape" && draft !== undefined) setDraft(undefined);
            else if (key === "Home" && Number.isFinite(min)) commit(min);
            else if (key === "End" && Number.isFinite(max)) commit(max);
            else if (key === "ArrowUp" || key === "ArrowDown")
              commit(moveNumber(current, key === "ArrowUp" ? step : -step));
            else return;
            event.preventDefault();
            event.stopPropagation();
          }}
        />
        {!isCurrency(unit) && suffix}
        <button
          type="button"
          tabIndex={-1}
          aria-label={t("Increase {name}", { name: label })}
          disabled={current >= max}
          onClick={() => commit(moveNumber(current, step))}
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

export function Input({
  label,
  value,
  onChange,
  placeholder,
  rows,
  maxLength,
}: GenuiProps<"Input"> & { maxLength?: number }) {
  const id = useId();
  const [editingLines, editLines] = useState(false);
  const multiline = rows !== undefined || editingLines || /[\r\n]/.test(value);
  const field = {
    id,
    className: "genui-input",
    autoComplete: "off",
    value,
    maxLength,
    placeholder,
    "aria-describedby": maxLength ? `${id}-limit` : undefined,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      onChange(event.currentTarget.value),
  };
  return (
    <div className="genui-field">
      <div className="genui-field-head">
        <label htmlFor={id}>{label}</label>
        {maxLength && (
          <span id={`${id}-limit`}>
            {value.length} / {maxLength}
          </span>
        )}
      </div>
      {multiline ? (
        <textarea
          {...field}
          rows={rows ?? 3}
          onFocus={() => editLines(true)}
          onBlur={() => editLines(false)}
        />
      ) : (
        <input type="text" {...field} />
      )}
    </div>
  );
}
