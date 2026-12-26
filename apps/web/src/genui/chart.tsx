import { selectedRow } from "@eevee/genui";
import { type MouseEvent, useLayoutEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n.tsx";
import { Axes, seriesColor } from "./chart-axes.tsx";
import { useBrowse } from "./chart-browse.ts";
import { type ChartBox, chartPoints, chartSeries, liesFlat } from "./chart-data.ts";
import { Bars, Pie } from "./chart-list.tsx";
import { isTight, withUnit } from "./format.ts";
import type { GenuiProps } from "./props.ts";
import { useFormat } from "./use-format.ts";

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

export function Chart({ type, title, data, x, y, unit, selected, onSelect }: GenuiProps<"Chart">) {
  const { t } = useI18n();
  const { quantity, compact } = useFormat();
  const series = useMemo(() => chartSeries({ type, y }), [type, y]);
  const points = useMemo(() => chartPoints(data, x, series), [data, x, series]);
  const chosen = useMemo(() => selectedRow(data, x, selected), [data, x, selected]);
  const choose =
    onSelect &&
    ((index: number) => {
      const key = points[index]?.key;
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
  const shared = { points, show, active, chosen, follow, choose };

  function onClick({ target }: MouseEvent) {
    const point = target instanceof Element && target.closest("[data-point]");
    if (point) choose?.(Number(point.getAttribute("data-point")));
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
        onPointerLeave={(event) => follow(event)}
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
            .join(", ")}${active === chosen ? `, ${t("selected")}` : ""}`}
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
    </figure>
  );
}
