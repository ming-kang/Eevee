import { durationText, type ViewNode, withUnit } from "@eevee/genui";
import { type MouseEvent, type ReactNode, useMemo, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { labels } from "../labels.ts";
import { DataTable } from "./DataTable.tsx";
import { extent, fraction, linePath, type PlotRow, pieSections, plotData } from "./plot.ts";

type Element = Exclude<ViewNode, string>;
const palette = [
  "var(--accent)",
  "var(--success)",
  "var(--md-blue)",
  "var(--warning)",
  "var(--danger)",
  "var(--md-violet)",
];
const paint = (i: number) => palette[i % palette.length];
const left = 54,
  right = 378,
  top = 12,
  bottom = 160;

export function Sparkline({ node }: { node: Element }) {
  const { values, label, min, max, tone } = node.props;
  if (!Array.isArray(values)) return null;
  const bounds = extent(values);
  const lo = typeof min === "number" ? min : bounds.min;
  const hi = typeof max === "number" ? max : bounds.max;
  const d = linePath(
    values,
    (i) => 2 + (112 * i) / (values.length - 1),
    (n) => 28 - 24 * fraction(n, lo, hi),
  );
  return (
    <svg
      className="md-spark"
      viewBox="0 0 116 32"
      data-tone={tone}
      role="img"
      aria-label={String(label)}
    >
      <title>
        {String(label)}: {values.join(", ")}
      </title>
      <path
        d={d}
        stroke="currentColor"
        strokeWidth={2.2}
        fill="none"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

function cartesian(
  rows: PlotRow[],
  type: unknown,
  series: { key: string }[],
  format: (value: number) => string,
) {
  const bar = type === "bar";
  const scatter = type === "scatter";
  const band = (right - left) / rows.length;
  const horizontal = extent(rows.map((row) => row.horizontal));
  const bounds = extent(
    rows.flatMap((row) => row.values),
    bar,
  );
  const x = (i: number) =>
    scatter
      ? left + (right - left) * fraction(rows[i]?.horizontal ?? 0, horizontal.min, horizontal.max)
      : left + (i + 0.5) * band;
  const y = (n: number) => bottom - (bottom - top) * fraction(n, bounds.min, bounds.max);
  const axes = [0, 0.5, 1].map((t) => {
    const value = bounds.max * (1 - t) + bounds.min * t;
    const text = format(value);
    return (
      <g key={t}>
        <line className="md-plot-grid" x1={left} x2={right} y1={y(value)} y2={y(value)} />
        <text x={left - 8} y={y(value) + 4} textAnchor="end">
          {text.length > 7 ? value.toPrecision(2) : text}
        </text>
      </g>
    );
  });
  const step = Math.max(1, Math.ceil(rows.length / 5));
  const ticks = scatter
    ? [horizontal.min, horizontal.max].map((value, i) => (
        <text key={value} textAnchor={i ? "end" : "start"} x={i ? right : left} y={180}>
          {format(value)}
        </text>
      ))
    : rows
        .filter((row) => row.index % step === 0)
        .map((row) => {
          const caption = Array.from(row.name);
          const max = Math.max(2, Math.floor((band * step) / 14));
          return (
            <text key={row.index} x={x(row.index)} y={180} textAnchor="middle">
              {caption.length > max ? `${caption.slice(0, max - 1).join("")}…` : row.name}
            </text>
          );
        });
  const width = Math.min(42, band * 0.7) / series.length;
  const marks = series.map(({ key }, s) => {
    const values = rows.map((row) => row.values[s]);
    const d = type === "line" ? linePath(values, x, y) : "";
    return (
      <g key={key} fill={paint(s)}>
        {d && <path d={d} stroke={paint(s)} strokeWidth={2} strokeLinejoin="round" fill="none" />}
        {rows.map((row) => {
          const value = values[row.index];
          if (value === undefined) return null;
          if (!bar)
            return (
              <circle
                key={row.index}
                cx={x(row.index)}
                cy={y(value)}
                r={scatter ? 4 : rows.length < 80 ? 2.8 : 1.2}
              />
            );
          return (
            <rect
              key={row.index}
              x={x(row.index) + (s - series.length / 2) * width}
              y={Math.min(y(0), y(value))}
              width={width * 0.93}
              height={Math.abs(y(value) - y(0))}
              rx={Math.min(2, width / 5)}
            />
          );
        })}
      </g>
    );
  });
  return {
    graphic: (
      <>
        {axes}
        {ticks}
        {marks}
      </>
    ),
    highlight: (row: PlotRow) => (
      <line
        x1={x(row.index)}
        x2={x(row.index)}
        y1={top}
        y2={bottom}
        stroke="currentColor"
        strokeDasharray="3 4"
      />
    ),
    hit: (px: number, py: number) => {
      if (!scatter) return Math.max(0, Math.min(rows.length - 1, Math.floor((px - left) / band)));
      let best = Infinity,
        index = 0;
      for (const row of rows)
        for (const n of row.values) {
          if (n === undefined) continue;
          const distance = Math.hypot(x(row.index) - px, y(n) - py);
          if (distance < best) {
            best = distance;
            index = row.index;
          }
        }
      return index;
    },
  };
}

function pie(rows: PlotRow[]) {
  const slices = pieSections(rows);
  const graphic = slices.map((slice) => (
    <circle
      key={slice.index}
      cx={196}
      cy={94}
      r={62}
      fill="none"
      stroke={paint(slice.index)}
      pathLength={1}
      strokeWidth={42}
      strokeDasharray={`${slice.size} 1`}
      strokeDashoffset={-slice.start}
      transform="rotate(-90 196 94)"
    />
  ));
  return {
    graphic,
    highlight: (row: PlotRow) => (
      <text x={196} y={99} textAnchor="middle" fontWeight={600}>
        {Math.round((slices[row.index]?.size ?? 0) * 1000) / 10}%
      </text>
    ),
    hit: (x: number, y: number) => {
      const angle = (Math.atan2(x - 196, 94 - y) / (2 * Math.PI) + 1) % 1;
      return slices.find((s) => angle >= s.start && angle < s.start + s.size)?.index ?? 0;
    },
  };
}

export function Chart({ node, render }: { node: Element; render: (child: ViewNode) => ReactNode }) {
  const locale = useLocale();
  const t = labels[locale];
  const [cursor, setCursor] = useState<number>();
  const [expanded, setExpanded] = useState(false);
  const { title, type, unit, onSelect, selected } = node.props;
  const number = useMemo(
    () => new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }),
    [locale],
  );
  const { rows, series, clock, headings } = useMemo(() => plotData(node.props), [node]);
  const plot = useMemo(
    () => (type === "pie" ? pie(rows) : cartesian(rows, type, series, number.format)),
    [rows, type, series, number],
  );
  const chosen = rows.find((row) => row.id !== undefined && row.id === selected);
  const row = (cursor !== undefined ? rows[cursor] : undefined) ?? chosen ?? rows[0];
  if (!row) return <span>{t.empty}</span>;
  const values = row.values.map((n) =>
    n === undefined
      ? "—"
      : clock
        ? durationText(n, unit)
        : withUnit(number.format(n), String(unit ?? "")),
  );
  const summary = `${row.name}: ${values.map((value, i) => `${headings[i]} ${value}`).join(", ")}`;
  function pick(i: number) {
    setCursor(i);
    const id = rows[i]?.id;
    if (typeof onSelect === "function" && id !== undefined) onSelect(id);
  }
  function location(event: MouseEvent<HTMLDivElement>) {
    const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
    return plot.hit(((event.clientX - left) * 392) / width, ((event.clientY - top) * 190) / height);
  }
  return (
    <figure className="md-chart">
      <figcaption>
        <strong>{String(title)}</strong>
        <span>{String(node.props.xLabel ?? "")}</span>
      </figcaption>
      <div
        className="md-plot"
        role="slider"
        tabIndex={0}
        aria-label={String(title)}
        aria-description={t.chartHelp}
        aria-valuemin={1}
        aria-valuemax={rows.length}
        aria-valuenow={row.index + 1}
        aria-valuetext={summary}
        onPointerMove={(e) => {
          if (e.pointerType !== "touch") setCursor(location(e));
        }}
        onPointerLeave={() => {
          if (chosen) setCursor(undefined);
        }}
        onClick={(e) => pick(location(e))}
        onKeyDown={(event) => {
          if (event.ctrlKey || event.altKey || event.metaKey) return;
          const i = row.index;
          switch (event.key) {
            case "Home":
              setCursor(0);
              break;
            case "End":
              setCursor(rows.length - 1);
              break;
            case "ArrowRight":
            case "ArrowUp":
              setCursor(Math.min(i + 1, rows.length - 1));
              break;
            case "ArrowLeft":
            case "ArrowDown":
              setCursor(Math.max(i - 1, 0));
              break;
            case "Enter":
            case " ":
              pick(i);
              break;
            default:
              return;
          }
          event.preventDefault();
        }}
      >
        <svg viewBox="0 0 392 190" aria-hidden="true">
          <title>{summary}</title>
          {plot.graphic}
          {plot.highlight(row)}
        </svg>
      </div>
      <div className="md-legend">
        <strong>{row.name}</strong>
        {values.map((value, i) => (
          <span key={series[i]?.key}>
            <i style={{ background: paint(type === "pie" ? row.index : i) }} />
            {headings[i]} {value}
          </span>
        ))}
      </div>
      <details onToggle={(e) => setExpanded(e.currentTarget.open)}>
        <summary>{t.data}</summary>
        {expanded && <DataTable node={node} render={render} />}
      </details>
    </figure>
  );
}
