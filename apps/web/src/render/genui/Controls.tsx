import { type ViewNode, withUnit } from "@eevee/genui";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { Button, IconButton, SegmentedControl } from "../../ui/index.ts";
import { labels } from "../labels.ts";

type Element = Exclude<ViewNode, string>;
type Props = Element["props"];

export function Tabs({ node, render }: { node: Element; render: (child: ViewNode) => ReactNode }) {
  const [selected, setSelected] = useState<string>();
  const t = labels[useLocale()];
  const { props, children } = node;
  const panels = children.flatMap((child) =>
    typeof child === "object" && child.tag === "Tabs.Panel"
      ? [
          {
            value: String(child.props.value ?? child.key),
            label: String(child.props.label),
            child,
          },
        ]
      : [],
  );
  const value = typeof props.value === "string" ? props.value : selected;
  const current = panels.find((panel) => panel.value === value) ?? panels[0];
  if (!current) return null;
  return (
    <div className="md-g-stack">
      <SegmentedControl
        label={String(props.label ?? t.options)}
        options={panels}
        value={current.value}
        onChange={(choice) => {
          if (typeof props.onChange === "function") props.onChange(choice);
          else setSelected(choice);
        }}
      />
      {render(current.child)}
    </div>
  );
}

function Choice({
  id,
  options,
  value,
  change,
}: {
  id: string;
  options: unknown;
  value: unknown;
  change: (value: unknown) => void;
}) {
  if (!Array.isArray(options)) return null;
  const entries = options.map((item) =>
    typeof item === "object" && item
      ? { label: String(item.label), value: item.value }
      : { label: String(item), value: item },
  );
  return (
    <select
      id={id}
      value={entries.findIndex((entry) => entry.value === value)}
      onChange={(event) => change(entries[event.currentTarget.selectedIndex]?.value)}
    >
      {entries.map(({ label, value }, index) => (
        <option key={`${typeof value}:${value}`} value={index}>
          {label}
        </option>
      ))}
    </select>
  );
}

export function Control({
  tag,
  props,
  children,
}: {
  tag: string;
  props: Props;
  children: ReactNode;
}) {
  const t = labels[useLocale()];
  const id = useId();
  const { onChange, onClick, label, value, min, max, step, rows, placeholder } = props;
  const change = (next: unknown) => {
    if (typeof onChange === "function") onChange(next);
  };
  if (tag === "Button")
    return (
      <Button
        variant={props.variant === "primary" ? "solid" : "outline"}
        disabled={!!props.disabled}
        onClick={() => {
          if (typeof onClick === "function") onClick();
        }}
      >
        <span>{children}</span>
      </Button>
    );
  if (tag === "Steps") {
    const index = Number(props.index);
    const count = Number(props.count);
    return (
      <div className="md-g-control">
        {String(label)}
        <IconButton aria-label={t.earlier} disabled={index === 0} onClick={() => change(index - 1)}>
          <ChevronLeft size={16} />
        </IconButton>
        {index + 1} / {count}
        <IconButton
          aria-label={t.later}
          disabled={index >= count - 1}
          onClick={() => change(index + 1)}
        >
          <ChevronRight size={16} />
        </IconButton>
      </div>
    );
  }
  if (tag === "Checkbox")
    return (
      <label className="md-g-control">
        <input
          type="checkbox"
          checked={!!props.checked}
          onChange={(e) => change(e.currentTarget.checked)}
        />
        {String(label)}
      </label>
    );
  function field() {
    if (tag === "Select")
      return <Choice id={id} options={props.options} value={value} change={change} />;
    if (tag === "Number" || tag === "Slider")
      return (
        <>
          <input
            id={id}
            type={tag === "Slider" ? "range" : "number"}
            value={Number(value)}
            min={min as number | undefined}
            max={max as number | undefined}
            step={Number(step ?? 1)}
            onChange={(event) => {
              if (
                event.currentTarget.validity.valid &&
                Number.isFinite(event.currentTarget.valueAsNumber)
              )
                change(event.currentTarget.valueAsNumber);
            }}
          />
          {tag === "Slider" && (
            <output>
              {String(props.valueText ?? withUnit(String(value), String(props.unit ?? "")))}
            </output>
          )}
        </>
      );
    if (tag === "Input" && typeof rows === "number")
      return (
        <textarea
          id={id}
          rows={rows}
          placeholder={String(placeholder ?? "")}
          value={String(value)}
          onChange={(e) => change(e.currentTarget.value)}
        />
      );
    const type = tag === "DatePicker" ? "date" : tag === "TimePicker" ? "time" : "text";
    return (
      <input
        id={id}
        type={type}
        value={String(value)}
        min={min as string | undefined}
        max={max as string | undefined}
        placeholder={String(placeholder ?? "")}
        onChange={(e) => change(e.currentTarget.value)}
      />
    );
  }
  return (
    <div className="md-g-control">
      <label htmlFor={id}>{String(label)}</label>
      {field()}
    </div>
  );
}
