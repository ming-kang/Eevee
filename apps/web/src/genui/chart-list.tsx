import type { PointerEvent } from "react";
import type { PlotProps } from "./chart-axes.tsx";
import { seriesColor } from "./chart-axes.tsx";
import { type ChartPoint, largest } from "./chart-data.ts";
import { useFirstRows } from "./first-rows.tsx";

const rowState = ({ active, chosen }: PlotProps, index: number) => ({
  "data-point": index,
  "data-active": active === index || undefined,
  "data-chosen": chosen === index || undefined,
});

const pointing = (follow: PlotProps["follow"], index: number) => {
  const point = (event: PointerEvent) => follow(event, index);
  return { onPointerEnter: point, onPointerMove: point, onPointerDown: point };
};

const useShownPoints = ({ points, active, chosen }: PlotProps) =>
  useFirstRows<ChartPoint>(points, Math.max(active ?? 0, chosen ?? 0));

export function Bars(props: PlotProps) {
  const { points, show, follow } = props;
  const top = largest(points.map(({ values }) => values[0] ?? 0)) || 1;
  const { rows, more } = useShownPoints(props);
  return (
    <>
      <div className="genui-bars" aria-hidden="true">
        {rows.map(({ name, values: [value] }, index) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: names may repeat and points have no other identity.
            key={index}
            {...rowState(props, index)}
            {...pointing(follow, index)}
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

export function Pie(props: PlotProps) {
  const { points, show, active, chosen, follow } = props;
  const { rows, more } = useShownPoints(props);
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
                stroke={seriesColor(index)}
                data-point={index}
                strokeWidth={active === index || chosen === index ? PIE.activeRing : PIE.ring}
                strokeDasharray={`${Math.max(length / 2, length - gap)} ${round}`}
                strokeDashoffset={-offset}
                transform={`rotate(-90 ${middle} ${middle})`}
                {...pointing(follow, index)}
              />
            );
          })}
        </svg>
        <div>
          {rows.map(({ name, values: [value] }, index) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: names may repeat and points have no other identity.
              key={index}
              {...rowState(props, index)}
              {...pointing(follow, index)}
            >
              <i style={{ background: seriesColor(index) }} />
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
