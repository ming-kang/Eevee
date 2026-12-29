import { chartFields, durationText, isTight, selectedRow, withUnit } from "@eevee/genui";
import { ChartNoAxesCombined, Table2 } from "lucide-react";
import { type MouseEvent, useId, useLayoutEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n.tsx";
import { Axes, seriesColor } from "./chart-axes.tsx";
import { useBrowse } from "./chart-browse.ts";
import {
  type ChartBox,
  chartPoints,
  chartTicks,
  liesFlat,
  pieShares,
  sparkGeometry,
  tickFormat,
} from "./chart-data.ts";
import { chartDomain } from "./chart-domain.ts";
import { Bars, Pie } from "./chart-list.tsx";
import type { GenuiProps } from "./props.ts";
import { Table } from "./table.tsx";
import { useFormat } from "./use-format.ts";

export function Sparkline({ values, label, unit, min, max, tone }: GenuiProps<"Sparkline">) {
  const { precise } = useFormat();
  const { t } = useI18n();
  const shape = sparkGeometry(values, min, max);
  if (!shape) return <span className="genui-empty">{t("No data")}</span>;
  const readings = values.map((value) =>
    value === null ? t("No data") : withUnit(precise(value), unit),
  );
  const title = `${label}: ${readings.join(", ")}`;
  return (
    <svg
      className="genui-spark"
      viewBox="0 0 100 24"
      role="img"
      aria-label={title}
      data-tone={tone}
    >
      <title>{title}</title>
      <path
        d={shape.d}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {shape.dots.map(({ x, y }) => (
        <circle key={x} cx={x} cy={y} r={2} fill="currentColor" />
      ))}
    </svg>
  );
}

function useChartBox(element: HTMLElement | null) {
  const [box, setBox] = useState<ChartBox>({ width: 0, text: 11 });
  useLayoutEffect(() => {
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
  }, [element]);
  return box;
}

export function Chart({
  type: requested,
  title,
  data: rows,
  x,
  y,
  xLabel,
  yLabel,
  selectBy: identity,
  unit,
  format,
  selected,
  onSelect,
}: GenuiProps<"Chart">) {
  const { t } = useI18n();
  const { precise, compact } = useFormat();
  const scatter = requested === "scatter";
  const [table, setTable] = useState(false);
  const caption = useId();
  const data = useMemo(
    () => (scatter ? [...rows].sort((a, b) => Number(a[x]) - Number(b[x])) : rows),
    [scatter, rows, x],
  );
  const fields = useMemo(
    () => chartFields(data, { type: requested, x, y, selectBy: identity, yLabel, format, unit }),
    [data, requested, x, y, identity, yLabel, format, unit],
  );
  const { series, clock, selectBy, separate, headings } = fields;
  const points = useMemo(() => chartPoints(data, fields, xLabel), [data, fields, xLabel]);
  const domain = useMemo(
    () =>
      chartDomain(
        requested,
        points.map(({ key }) => key),
      ),
    [requested, points],
  );
  const chosen = useMemo(() => selectedRow(data, selectBy, selected), [data, selectBy, selected]);
  const choose =
    onSelect &&
    ((index: number) => {
      const key = points[index]?.selection;
      if (key !== undefined) onSelect(key);
    });
  // There is no plot while there is no data, so what watches it has to follow the element.
  const [plot, setPlot] = useState<HTMLElement | null>(null);
  const { active, browse, follow, onKeyDown } = useBrowse(points, { plot, chosen, choose });
  const box = useChartBox(plot);
  const known = useMemo(
    () => points.flatMap(({ values }) => values.filter((value) => value !== undefined)),
    [points],
  );
  if (!known.length) return <p className="genui-empty">{t("No data to draw")}</p>;

  const several = series.length > 1;
  const horizontal = xLabel ?? (scatter ? x : undefined);
  const vertical = yLabel ?? (scatter && !several ? series[0]?.label : undefined);
  const noReading = scatter
    ? points.filter(({ values }) => values.every((v) => v === undefined)).length
    : 0;
  const shares = requested === "pie" ? pieShares(points.map(({ values }) => values[0])) : undefined;
  const type = requested === "pie" && !shares ? "bar" : requested;
  const flat = liesFlat(
    { type, series: series.length },
    points.map(({ name }) => name),
    known,
    box,
  );
  const labeled = flat || type === "pie";
  const show = (value: number | undefined) =>
    value === undefined
      ? t("No data")
      : clock
        ? durationText(value, unit)
        : withUnit(precise(value), unit);
  const ticks = chartTicks(type, known, clock ? "duration" : undefined);
  const label = tickFormat(
    ticks,
    clock ? (n) => durationText(n, unit) : compact,
    clock ? (n) => `${precise(n)} s` : precise,
  );
  const tick = (value: number) => withUnit(label(value), isTight(unit) ? unit : undefined);
  const shared = { points, show, active, chosen, follow, choose };

  function onClick({ target }: MouseEvent) {
    const point = target instanceof Element && target.closest("[data-point]");
    if (point) choose?.(Number(point.getAttribute("data-point")));
  }

  const spoken = active === undefined ? undefined : points[active];
  return (
    <figure className="genui-chart">
      <figcaption>
        <span id={caption}>
          {title}
          {!table && vertical && (
            <small>
              {vertical}
              {unit && !isTight(unit) && !labeled && ` (${unit})`}
            </small>
          )}
          {!table && !vertical && unit && !isTight(unit) && !labeled && <small>{unit}</small>}
          {domain.context && <small>{domain.context}</small>}
          {!table && noReading > 0 && (
            <small>{t("{count} without a reading", { count: noReading })}</small>
          )}
        </span>
        <button
          type="button"
          className="genui-chart-view"
          aria-describedby={caption}
          onClick={() => {
            browse();
            setTable(!table);
          }}
        >
          {table ? <ChartNoAxesCombined aria-hidden="true" /> : <Table2 aria-hidden="true" />}
          {table ? t("Back to chart") : t("View data")}
        </button>
        {!table && several && (
          <span className="genui-legend">
            {series.map(({ key, label }, index) => (
              <span key={key}>
                <i
                  style={{ background: seriesColor(index) }}
                  data-line={type === "line" || undefined}
                />
                {label}
              </span>
            ))}
          </span>
        )}
      </figcaption>
      {table ? (
        <Table
          columns={[
            ...(separate ? [{ key: "identity", label: selectBy }] : []),
            { key: "position", label: horizontal ?? x },
            ...headings.map((label, i) => ({ key: `series${i}`, label })),
          ]}
          rows={points.map(({ selection, key, values }) => ({
            id: onSelect || chosen !== undefined ? selection : undefined,
            identity: selection,
            position: key,
            ...Object.fromEntries(values.map((value, i) => [`series${i}`, show(value)])),
          }))}
          selected={selected}
          onSelect={onSelect}
        />
      ) : (
        <>
          {/* biome-ignore lint/a11y/useSemanticElements: a fieldset can't hold a plot without form semantics. */}
          <div
            ref={setPlot}
            className="genui-plot"
            role="group"
            aria-label={t(
              choose
                ? "{title}. Use the arrow keys to read the data and Enter to select."
                : "{title}. Use the arrow keys to read the data.",
              { title },
            )}
            data-selectable={!!choose || undefined}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: the arrow keys read the data points.
            tabIndex={0}
            onKeyDown={onKeyDown}
            onClick={onClick}
            onBlur={() => browse()}
            onPointerCancel={() => browse()}
            onPointerLeave={(event) => follow(event)}
          >
            {shares ? (
              <Pie {...shared} shares={shares} />
            ) : flat ? (
              <Bars {...shared} />
            ) : (
              box.width > 0 && (
                <Axes {...shared} {...{ box, domain, series, known, type, tick, ticks }} />
              )
            )}
          </div>
          {horizontal && (
            <div aria-hidden="true" className="genui-axis">
              {horizontal}
            </div>
          )}
          <span className="sr-only" aria-live="polite">
            {spoken &&
              `${spoken.name}: ${series
                .map(
                  ({ label }, index) =>
                    `${several ? `${label} ` : vertical ? `${vertical} ` : ""}${show(spoken.values[index])}`,
                )
                .join(", ")}${active === chosen ? `, ${t("selected")}` : ""}`}
          </span>
          {/* Tables keep their intrinsic minimum width even when clipped. */}
          <div className="sr-only">
            <table>
              <caption>{title}</caption>
              <thead>
                <tr>
                  <th scope="col">{horizontal ?? x}</th>
                  {series.map(({ key }, i) => (
                    <th key={key} scope="col">
                      {headings[i]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {points.map(({ name, values }, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: names may repeat and points have no other identity.
                  <tr key={index}>
                    <th scope="row">
                      {name}
                      {index === chosen && ` (${t("selected")})`}
                    </th>
                    {series.map(({ key }, order) => (
                      <td key={key}>{show(values[order])}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </figure>
  );
}
