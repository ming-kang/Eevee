import { type MouseEvent, type PointerEvent, useMemo, useRef } from "react";
import {
  axisRatio,
  type ChartBox,
  type ChartPoint,
  largest,
  linePath,
  nameSpots,
  nameThatFits,
  pointScale,
  type Series,
  scatterScale,
  tickFormat,
  tipPosition,
} from "./chart-data.ts";
import type { Domain } from "./chart-domain.ts";
import { textWidth } from "./format.ts";
import { useFormat } from "./use-format.ts";

export type PlotProps = {
  readonly points: readonly ChartPoint[];
  readonly show: (value: number | undefined) => string;
  readonly active?: number;
  readonly chosen?: number;
  readonly follow: (event: PointerEvent, index: number) => void;
  readonly choose?: (index: number) => void;
};

export const seriesColor = (index: number) => `var(--genui-series-${(index % 6) + 1})`;

export function Axes({
  points,
  domain,
  show,
  active,
  chosen,
  follow,
  choose,
  box: { width, text },
  series,
  known,
  type,
  tick: showTick,
  ticks,
}: PlotProps & {
  box: ChartBox;
  domain: Domain;
  series: readonly Series[];
  known: readonly number[];
  type: "bar" | "line" | "pie" | "scatter";
  tick: (value: number) => string;
  ticks: readonly number[];
}) {
  const height = Math.round(Math.min(200, Math.max(150, width * 0.36)));
  const low = ticks[0] ?? 0;
  const high = ticks.at(-1) ?? 1;
  const left = Math.min(
    width * 0.6,
    Math.ceil(largest(ticks.map((tick) => textWidth(showTick(tick), text)))) + 8,
  );
  const right = width - 4;
  const top = text + 6;
  const { compact, precise } = useFormat();
  const scale = useMemo(() => pointScale(domain, left, right), [domain, left, right]);
  const dots = useMemo(
    () => (type === "scatter" ? scatterScale(points, left, right) : undefined),
    [type, points, left, right],
  );
  const { band, highlight } = scale;
  const { middle, near } = dots ?? scale;
  const names = useMemo(
    () => (dots ? dots.ticks.map(tickFormat(dots.ticks, compact, precise)) : domain.labels),
    [dots, domain, compact, precise],
  );
  const labels = useMemo(
    () => names.map((name) => nameThatFits(name, width / Math.min(2, names.length) - 8, text)),
    [names, width, text],
  );
  const spots = useMemo(
    () =>
      nameSpots(labels, {
        left,
        right,
        width,
        text,
        chosen: dots ? undefined : chosen,
        middle: dots?.tickAt ?? middle,
      }),
    [labels, left, right, width, text, chosen, middle, dots],
  );
  const direct =
    type === "bar" &&
    series.length === 1 &&
    known.length === points.length &&
    spots.length === points.length &&
    points.every(({ name }, index) => name === labels[index]) &&
    known.every((value) => textWidth(show(value), text) < band - 2);
  const bottom = height - text - 10 - (direct && low < 0 ? text + 5 : 0);
  const y = (value: number) => bottom - axisRatio(value, low, high) * (bottom - top);
  const selected = dots || chosen === undefined ? undefined : highlight(chosen);
  const spot = active === undefined ? undefined : points[active];
  const focus = active ?? chosen;
  const reading =
    dots && series.length === 1 && focus !== undefined ? points[focus]?.values[0] : undefined;
  const touch = useRef<{ from: number; dragged: boolean }>(undefined);
  const pointAt = ({ target, currentTarget, clientX, clientY }: MouseEvent<SVGSVGElement>) => {
    // A name may be moved in from the edge, away from its point.
    const named = target instanceof SVGElement && target.dataset.names;
    if (named) return Number(named);
    const box = currentTarget.getBoundingClientRect();
    return near(clientX - box.left, clientY - box.top, points, y);
  };
  const nearest = (event: PointerEvent<SVGSVGElement>) =>
    Math.max(0, Math.min(points.length - 1, pointAt(event)));
  const point = (event: PointerEvent<SVGSVGElement>) => follow(event, nearest(event));
  return (
    <>
      <svg
        width={width}
        height={height}
        aria-hidden="true"
        onPointerEnter={point}
        onPointerMove={point}
        onPointerDown={(event) => {
          touch.current = undefined;
          if (event.isPrimary && event.pointerType === "touch") {
            touch.current = { from: event.clientX, dragged: false };
            event.currentTarget.setPointerCapture(event.pointerId);
          }
          point(event);
        }}
        onPointerUp={(event) => {
          const start = touch.current;
          if (!start || !event.isPrimary || Math.abs(event.clientX - start.from) < 6) return;
          start.dragged = true;
          point(event);
          choose?.(nearest(event));
        }}
        onPointerCancel={() => {
          touch.current = undefined;
        }}
        onClick={(event) => {
          if (!touch.current?.dragged) choose?.(pointAt(event));
        }}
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
        {selected && (
          <g className="genui-chosen">
            <rect {...selected} y={top} height={bottom - top} rx={4} />
            <path d={`M${selected.x} ${bottom}h${selected.width}`} />
          </g>
        )}
        {!dots && active !== undefined && (
          <rect
            {...highlight(active)}
            y={top}
            height={bottom - top}
            rx={4}
            className="genui-band"
          />
        )}
        {reading !== undefined && focus !== undefined && (
          <path
            d={`M${left} ${y(reading)} H${middle(focus)} V${bottom}`}
            fill="none"
            stroke={seriesColor(0)}
            strokeDasharray="3 3"
            opacity={0.65}
          />
        )}
        {spots.map(({ index, x }) => (
          <text
            key={index}
            x={x}
            y={height - 3}
            textAnchor="middle"
            data-names={dots ? undefined : index}
            data-chosen={(!dots && index === chosen) || undefined}
          >
            {labels[index]}
          </text>
        ))}
        {series.map(({ key }, order) => {
          const values = points.map((item) => item.values[order]);
          if (dots) return <Dots key={key} {...{ values, middle, y, order, chosen, active }} />;
          return type === "line" ? (
            <Line
              key={key}
              {...{ values, middle, y, order }}
              chosen={chosen}
              active={active ?? chosen ?? values.length - 1}
            />
          ) : (
            <Columns
              key={key}
              {...{ values, middle, y, order, text }}
              size={Math.min(28, (band * 0.68) / series.length)}
              shift={order - series.length / 2}
              label={direct ? show : undefined}
            />
          );
        })}
      </svg>
      {active !== undefined && spot && !direct && (
        <div className="genui-tip" style={tipPosition(middle(active), width)}>
          <strong>{spot.name}</strong>
          {series.map(({ key, label }, order) => (
            <span key={key}>
              <i style={{ background: seriesColor(order) }} />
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

function Dots({
  values,
  middle,
  y,
  order,
  active,
  chosen,
}: MarkProps & { active?: number; chosen?: number }) {
  const color = seriesColor(order);
  const mark = (index: number | undefined, selected: boolean) => {
    if (index === undefined) return null;
    const value = values[index];
    if (value === undefined) return null;
    return (
      <>
        {selected && (
          <circle
            cx={middle(index)}
            cy={y(value)}
            r={7.5}
            stroke={color}
            strokeWidth={1.5}
            fill="none"
          />
        )}
        <circle
          cx={middle(index)}
          cy={y(value)}
          r={selected ? 6 : 5}
          data-chosen={selected || undefined}
        />
      </>
    );
  };
  // Round line caps keep dense clouds to one SVG path per series.
  const path = values
    .map((value, i) => (value === undefined ? "" : `M${middle(i)} ${y(value)}h0.01`))
    .join("");
  return (
    <g fill={color}>
      <path
        d={path}
        stroke={color}
        strokeWidth={7}
        strokeLinecap="round"
        opacity={0.82}
        fill="none"
      />
      {active !== chosen && mark(active, false)}
      {mark(chosen, true)}
    </g>
  );
}

function Line({
  values,
  middle,
  y,
  order,
  active,
  chosen,
}: MarkProps & { active: number; chosen?: number }) {
  const alone = (index: number) =>
    values[index - 1] === undefined && values[index + 1] === undefined;
  return (
    <g fill={seriesColor(order)}>
      <path
        d={linePath(values, middle, y)}
        fill="none"
        stroke={seriesColor(order)}
        strokeWidth={1.75}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      {values.map(
        (value, index) =>
          value !== undefined &&
          (index === active ||
            index === chosen ||
            alone(index) ||
            (values.length <= 12 &&
              (index === 0 || middle(index) - middle(index - 1) >= 12) &&
              (index === values.length - 1 || middle(index + 1) - middle(index) >= 12))) && (
            <circle
              // biome-ignore lint/suspicious/noArrayIndexKey: points have no other identity.
              key={index}
              cx={middle(index)}
              cy={y(value)}
              r={index === chosen ? 5 : index === active ? 3.5 : 2.5}
              data-chosen={index === chosen || undefined}
            />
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
          fill={seriesColor(order)}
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
