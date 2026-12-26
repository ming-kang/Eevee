import { withUnit } from "@eevee/genui";
import { useI18n } from "../i18n.tsx";
import type { GenuiProps } from "./props.ts";
import { layTimeline, type Span } from "./timeline-data.ts";
import { useFormat } from "./use-format.ts";

export function Timeline({ items, unit }: GenuiProps<"Timeline">) {
  const { t } = useI18n();
  const { quantity } = useFormat();
  if (!items.length) return <p className="genui-empty">{t("No data")}</p>;
  const { spans, from, length, last, numbers, show } = layTimeline(items, quantity);
  const range = (span: Span) =>
    withUnit(
      span.last === span.start ? show(span.start) : `${show(span.start)} – ${show(span.last)}`,
      numbers ? unit : undefined,
    );
  const percent = (value: number) => `${(value / length) * 100}%`;
  return (
    <div className="genui-timeline">
      <ol>
        {spans.map((span, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: labels may repeat and rows have no other identity.
          <li key={index} data-tone={span.item.tone ?? "neutral"}>
            <span>{span.item.label}</span>
            <span>{range(span)}</span>
            <div aria-hidden="true">
              {span.end === undefined ? (
                <i
                  data-moment=""
                  style={{
                    left: percent(span.start - from),
                    transform: `translateX(-${percent(span.start - from)})`,
                  }}
                />
              ) : (
                <i
                  style={{
                    left: percent(span.start - from),
                    width: percent(span.end - span.start),
                  }}
                />
              )}
            </div>
          </li>
        ))}
      </ol>
      <div className="genui-timeline-axis" aria-hidden="true">
        <span>{show(from)}</span>
        <span>{show(last)}</span>
      </div>
    </div>
  );
}
