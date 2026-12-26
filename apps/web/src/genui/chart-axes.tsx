import type { MouseEvent, PointerEvent } from "react";
import {
  type ChartBox,
  type ChartPoint,
  largest,
  nameSpots,
  niceTicks,
  type Series,
  smallest,
} from "./chart-data.ts";
import { textWidth } from "./format.ts";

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
  const widestValue = largest(known.map((value) => textWidth(showTick(value), text)));
  const spots = nameSpots(
    points.map(({ name }) => name),
    { left, right, width, text, chosen },
  );
  const direct = type === "bar" && series.length === 1 && widestValue < band - 2;
  const spot = active === undefined ? undefined : points[active];
  const pointAt = ({ target, currentTarget, clientX }: MouseEvent<SVGSVGElement>) => {
    // A name may be moved in from the edge, away from its point.
    const named = target instanceof SVGElement && target.dataset.names;
    return named
      ? Number(named)
      : Math.floor((clientX - currentTarget.getBoundingClientRect().left - left) / band);
  };
  const point = (event: PointerEvent<SVGSVGElement>) =>
    follow(event, Math.max(0, Math.min(points.length - 1, pointAt(event))));
  return (
    <>
      <svg
        width={width}
        height={height}
        aria-hidden="true"
        onPointerEnter={point}
        onPointerMove={point}
        onPointerDown={point}
        onClick={(event) => choose?.(pointAt(event))}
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
        {chosen !== undefined && (
          <g className="genui-chosen">
            <rect x={left + band * chosen} y={top} width={band} height={bottom - top} rx={4} />
            <path d={`M${left + band * chosen} ${bottom}h${band}`} />
          </g>
        )}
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
        {spots.map(({ index, x }) => (
          <text
            key={index}
            x={x}
            y={height - 3}
            textAnchor="middle"
            data-names={index}
            data-chosen={index === chosen || undefined}
          >
            {points[index]?.name}
          </text>
        ))}
        {series.map(({ key }, order) => {
          const values = points.map((item) => item.values[order]);
          return type === "line" ? (
            <Line
              key={key}
              {...{ values, middle, y, order }}
              {...{ chosen }}
              active={active ?? chosen ?? values.length - 1}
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
        d={values
          .map((value, index) =>
            value === undefined
              ? ""
              : `${values[index - 1] === undefined ? "M" : "L"}${middle(index)} ${y(value)}`,
          )
          .join("")}
        fill="none"
        stroke={seriesColor(order)}
        strokeWidth={1.75}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      {values.map(
        (value, index) =>
          value !== undefined &&
          (index === active || index === chosen || alone(index)) && (
            <circle
              // biome-ignore lint/suspicious/noArrayIndexKey: points have no other identity.
              key={index}
              cx={middle(index)}
              cy={y(value)}
              r={index === chosen ? 5 : 3}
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
