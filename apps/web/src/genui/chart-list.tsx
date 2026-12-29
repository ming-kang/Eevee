import type { PointerEvent } from "react";
import type { PlotProps } from "./chart-axes.tsx";
import { seriesColor } from "./chart-axes.tsx";
import { type ChartPoint, largest, shareText } from "./chart-data.ts";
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
              {value !== undefined && value > 0 && (
                <i style={{ width: `${(value / top) * 100}%` }} />
              )}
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

export function Pie(props: PlotProps & { shares: readonly number[] }) {
  const { shares, show, active, chosen, follow } = props;
  const { rows, more } = useShownPoints(props);
  const round = 2 * Math.PI * PIE.radius;
  const gap = shares.filter(Boolean).length > 1 ? PIE.gap : 0;
  const middle = PIE.size / 2;
  let before = 0;
  return (
    <>
      <div className="genui-pie" aria-hidden="true">
        <svg viewBox={`0 0 ${PIE.size} ${PIE.size}`} aria-hidden="true">
          {shares.map((share, index) => {
            const length = share * round;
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
              <span>{shareText(shares[index] ?? 0)}</span>
            </div>
          ))}
        </div>
      </div>
      {more}
    </>
  );
}
