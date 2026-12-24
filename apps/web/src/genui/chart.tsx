import {
  type KeyboardEvent,
  type PointerEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useI18n } from "../i18n.tsx";
import {
  type ChartBox,
  chartSeries,
  largest,
  liesFlat,
  nameAt,
  niceTicks,
  numberAt,
  type Series,
  smallest,
} from "./chart-data.ts";
import { useFirstRows } from "./first-rows.tsx";
import { isTight, textWidth, withUnit } from "./format.ts";
import type { GenuiProps } from "./props.ts";
import { useFormat } from "./use-format.ts";

type Point = { readonly name: string; readonly values: readonly (number | undefined)[] };
type PlotProps = {
  readonly points: readonly Point[];
  readonly show: (value: number | undefined) => string;
  readonly active?: number;
  readonly setActive: (index?: number) => void;
};

const color = (index: number) => `var(--genui-series-${(index % 6) + 1})`;

function useChartBox() {
  const plot = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<ChartBox>({ width: 0, text: 11 });
  useLayoutEffect(() => {
    const element = plot.current;
    if (!element) return;
    const update = () =>
      setBox({
        width: element.clientWidth,
        text: Number.parseFloat(getComputedStyle(element).fontSize),
      });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { plot, box };
}

export function Chart({ type, title, data, x, y, unit }: GenuiProps<"Chart">) {
  const { t } = useI18n();
  const { quantity, compact } = useFormat();
  const { plot, box } = useChartBox();
  const [active, setActive] = useState<number>();
  const series = useMemo(() => chartSeries({ type, y }), [type, y]);
  const points = useMemo<Point[]>(
    () =>
      data.map((row) => ({
        name: nameAt(row, x),
        values: series.map(({ key }) => numberAt(row, key)),
      })),
    [data, x, series],
  );
  const known = useMemo(
    () => points.flatMap(({ values }) => values.filter((value) => value !== undefined)),
    [points],
  );
  if (!known.length) return <p className="genui-empty">{t("No data to draw")}</p>;

  const several = series.length > 1;
  const flat = liesFlat(
    { type, series: series.length },
    points.map(({ name }) => name),
    known,
    box,
  );
  const labeled = flat || type === "pie";
  const show = (value: number | undefined) =>
    value === undefined ? t("No data") : quantity(value, unit);
  const tick = (value: number) => (isTight(unit) ? withUnit(compact(value), unit) : compact(value));
  const shared = { points, show, active, setActive };

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape") setActive(undefined);
    const from = active ?? -1;
    const steps: Record<string, number> = {
      ArrowRight: from + 1,
      ArrowDown: from + 1,
      ArrowLeft: from - 1,
      ArrowUp: from - 1,
      Home: 0,
      End: points.length - 1,
    };
    const next = steps[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setActive(Math.max(0, Math.min(points.length - 1, next)));
  }

  const spoken = active === undefined ? undefined : points[active];
  return (
    <figure className="genui-chart">
      <figcaption>
        <span>
          {title}
          {unit && !isTight(unit) && !labeled && <small>{unit}</small>}
        </span>
        {several && (
          <span className="genui-legend">
            {series.map(({ key, label }, index) => (
              <span key={key}>
                <i style={{ background: color(index) }} data-line={type === "line" || undefined} />
                {label}
              </span>
            ))}
          </span>
        )}
      </figcaption>
      {/* biome-ignore lint/a11y/useSemanticElements: a fieldset can't hold a plot without form semantics. */}
      <div
        ref={plot}
        className="genui-plot"
        role="group"
        aria-label={t("{title}. Use the arrow keys to read the data.", { title })}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the arrow keys read the data points.
        tabIndex={0}
        onKeyDown={onKeyDown}
        onBlur={() => setActive(undefined)}
        onPointerLeave={() => setActive(undefined)}
      >
        {type === "pie" ? (
          <Pie {...shared} />
        ) : flat ? (
          <Bars {...shared} />
        ) : (
          box.width > 0 && <Axes {...shared} {...{ box, series, known, type, tick }} />
        )}
      </div>
      <span className="sr-only" aria-live="polite">
        {spoken &&
          `${spoken.name}: ${series
            .map(({ label }, index) => `${several ? `${label} ` : ""}${show(spoken.values[index])}`)
            .join(", ")}`}
      </span>
      <table className="sr-only">
        <caption>{title}</caption>
        <thead>
          <tr>
            <th scope="col">{x}</th>
            {series.map(({ key, label }) => (
              <th key={key} scope="col">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {points.map(({ name, values }, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: names may repeat and points have no other identity.
            <tr key={index}>
              <th scope="row">{name}</th>
              {series.map(({ key }, order) => (
                <td key={key}>{show(values[order])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

function Bars({ points, show, active, setActive }: PlotProps) {
  const top = largest(points.map(({ values }) => values[0] ?? 0)) || 1;
  const { rows, more } = useFirstRows(points);
  return (
    <>
      <div className="genui-bars" aria-hidden="true">
        {rows.map(({ name, values: [value] }, index) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: names may repeat and points have no other identity.
            key={index}
            data-active={active === index || undefined}
            onPointerEnter={() => setActive(index)}
          >
            <span>{name}</span>
            <span>
              <i style={{ width: `${((value ?? 0) / top) * 100}%` }} />
            </span>
            <span>{show(value)}</span>
          </div>
        ))}
      </div>
      {more}
    </>
  );
}

const PIE = { size: 108, radius: 42, ring: 14, activeRing: 18, gap: 1.5 };

function Pie({ points, show, active, setActive }: PlotProps) {
  const { rows, more } = useFirstRows(points);
  const amounts = points.map(({ values }) => Math.max(0, values[0] ?? 0));
  const total = amounts.reduce((sum, value) => sum + value, 0) || 1;
  const round = 2 * Math.PI * PIE.radius;
  const gap = amounts.filter(Boolean).length > 1 ? PIE.gap : 0;
  const middle = PIE.size / 2;
  let before = 0;
  return (
    <>
      <div className="genui-pie" aria-hidden="true">
        <svg viewBox={`0 0 ${PIE.size} ${PIE.size}`} aria-hidden="true">
          {amounts.map((value, index) => {
            const length = (value / total) * round;
            const offset = before;
            before += length;
            return (
              <circle
                // biome-ignore lint/suspicious/noArrayIndexKey: names may repeat and points have no other identity.
                key={index}
                cx={middle}
                cy={middle}
                r={PIE.radius}
                fill="none"
                stroke={color(index)}
                strokeWidth={active === index ? PIE.activeRing : PIE.ring}
                strokeDasharray={`${Math.max(length / 2, length - gap)} ${round}`}
                strokeDashoffset={-offset}
                transform={`rotate(-90 ${middle} ${middle})`}
                onPointerEnter={() => setActive(index)}
              />
            );
          })}
        </svg>
        <div>
          {rows.map(({ name, values: [value] }, index) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: names may repeat and points have no other identity.
              key={index}
              data-active={active === index || undefined}
              onPointerEnter={() => setActive(index)}
            >
              <i style={{ background: color(index) }} />
              <span>{name}</span>
              <span>{show(value)}</span>
              <span>{Math.round(((amounts[index] ?? 0) / total) * 100)}%</span>
            </div>
          ))}
        </div>
      </div>
      {more}
    </>
  );
}

function Axes({
  points,
  show,
  active,
  setActive,
  box: { width, text },
  series,
  known,
  type,
  tick: showTick,
}: PlotProps & {
  box: ChartBox;
  series: readonly Series[];
  known: readonly number[];
  type: "bar" | "line" | "pie";
  tick: (value: number) => string;
}) {
  const height = Math.round(Math.min(200, Math.max(150, width * 0.36)));
  const ticks = niceTicks(Math.min(0, smallest(known)), Math.max(0, largest(known)));
  const low = ticks[0] ?? 0;
  const high = ticks.at(-1) ?? 1;
  const left = Math.ceil(largest(ticks.map((tick) => textWidth(showTick(tick), text)))) + 8;
  const right = width - 4;
  const top = text + 6;
  const bottom = height - text - 10;
  const y = (value: number) => bottom - ((value - low) / (high - low)) * (bottom - top);
  const band = (right - left) / points.length;
  const middle = (index: number) => left + band * (index + 0.5);
  const widestName = largest(points.map(({ name }) => textWidth(name, text)));
  const widestValue = largest(known.map((value) => textWidth(showTick(value), text)));
  const stride = Math.max(1, Math.ceil((widestName + 8) / band));
  const direct = type === "bar" && series.length === 1 && widestValue < band - 2;
  const spot = active === undefined ? undefined : points[active];
  const point = (event: PointerEvent<SVGSVGElement>) => {
    const at = event.clientX - event.currentTarget.getBoundingClientRect().left - left;
    setActive(Math.max(0, Math.min(points.length - 1, Math.floor(at / band))));
  };
  return (
    <>
      <svg
        width={width}
        height={height}
        aria-hidden="true"
        onPointerMove={point}
        onPointerDown={point}
      >
        {ticks.map((tick) => (
          <g key={tick}>
            <line
              x1={left}
              x2={right}
              y1={y(tick)}
              y2={y(tick)}
              className="genui-gridline"
              data-zero={tick === 0 || undefined}
            />
            <text x={left - 8} y={y(tick)} dy="0.35em" textAnchor="end">
              {showTick(tick)}
            </text>
          </g>
        ))}
        {active !== undefined && (
          <rect
            x={left + band * active}
            y={top}
            width={band}
            height={bottom - top}
            rx={4}
            className="genui-band"
          />
        )}
        {points.map(
          ({ name }, index) =>
            index % stride === 0 && (
              // biome-ignore lint/suspicious/noArrayIndexKey: names may repeat and points have no other identity.
              <text key={index} x={middle(index)} y={height - 3} textAnchor="middle">
                {name}
              </text>
            ),
        )}
        {series.map(({ key }, order) => {
          const values = points.map((item) => item.values[order]);
          return type === "line" ? (
            <Line
              key={key}
              {...{ values, middle, y, order }}
              active={active ?? values.length - 1}
            />
          ) : (
            <Columns
              key={key}
              {...{ values, middle, y, order, text }}
              size={Math.min(28, (band * 0.68) / series.length)}
              shift={order - series.length / 2}
              label={direct ? showTick : undefined}
            />
          );
        })}
      </svg>
      {active !== undefined && spot && !direct && (
        <div
          className="genui-tip"
          style={
            middle(active) > width / 2
              ? { right: width - middle(active) + 10 }
              : { left: middle(active) + 10 }
          }
        >
          <strong>{spot.name}</strong>
          {series.map(({ key, label }, order) => (
            <span key={key}>
              <i style={{ background: color(order) }} />
              <span>{series.length > 1 && label}</span>
              <b>{show(spot.values[order])}</b>
            </span>
          ))}
        </div>
      )}
    </>
  );
}

type MarkProps = {
  readonly values: readonly (number | undefined)[];
  readonly middle: (index: number) => number;
  readonly y: (value: number) => number;
  readonly order: number;
};

function Line({ values, middle, y, order, active }: MarkProps & { active: number }) {
  const alone = (index: number) =>
    values[index - 1] === undefined && values[index + 1] === undefined;
  return (
    <g fill={color(order)}>
      <path
        d={values
          .map((value, index) =>
            value === undefined
              ? ""
              : `${values[index - 1] === undefined ? "M" : "L"}${middle(index)} ${y(value)}`,
          )
          .join("")}
        fill="none"
        stroke={color(order)}
        strokeWidth={1.75}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      {values.map(
        (value, index) =>
          value !== undefined &&
          (index === active || alone(index)) && (
            // biome-ignore lint/suspicious/noArrayIndexKey: points have no other identity.
            <circle key={index} cx={middle(index)} cy={y(value)} r={3} />
          ),
      )}
    </g>
  );
}

function Columns({
  values,
  middle,
  y,
  order,
  text,
  size,
  shift,
  label,
}: MarkProps & {
  text: number;
  size: number;
  shift: number;
  label?: (value: number) => string;
}) {
  return values.map((value, index) => {
    if (value === undefined) return null;
    const start = Math.min(y(value), y(0));
    const tall = Math.abs(y(value) - y(0));
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: points have no other identity.
      <g key={index}>
        <rect
          x={middle(index) + size * shift + 0.5}
          y={start}
          width={Math.max(1, size - 1)}
          height={value ? Math.max(1, tall) : 0}
          rx={Math.min(3, tall / 2)}
          fill={color(order)}
        />
        {label && (
          <text
            x={middle(index)}
            y={value < 0 ? start + tall + text : start - 5}
            textAnchor="middle"
            className="genui-value"
          >
            {label(value)}
          </text>
        )}
      </g>
    );
  });
}
