import type { CSSProperties, ReactNode } from "react";
import { clamp } from "./scale.ts";
import type { useRail } from "./use-rail.ts";
import "./reading-rail.css";

type Props = {
  rail: ReturnType<typeof useRail>;
  className: string;
  label: string;
  description?: string;
  level?: (index: number) => number;
  tickWidth?: (index: number) => number | undefined;
  preview: {
    rows: { index: number; label?: string; text: string; title?: string }[];
  };
  style?: CSSProperties;
  children?: ReactNode;
};

export function ReadingRail({
  rail,
  className,
  label,
  description,
  level,
  tickWidth,
  preview,
  style,
  children,
}: Props) {
  const { frame, turn, input, height, compact, location } = rail;
  if (!frame) return null;
  const number = `${turn + 1} / ${input.max}`;
  const size = Math.min(height - 4, 112);
  const top = clamp(location - size / 2, 2, height - size - 2);
  const identify = (index: number) => (level ? { "data-index": index } : { "data-turn": index });
  return (
    <div
      ref={rail.root}
      className={`reading-rail ${className}`}
      onPointerLeave={rail.leave}
      style={{ height, ...style }}
    >
      <div
        className="rail-track"
        aria-hidden="true"
        style={
          {
            "--track-start": `${Math.max(0, frame.offset)}px`,
            "--track-end": `${Math.max(0, height - frame.length - frame.offset)}px`,
          } as CSSProperties
        }
      >
        {frame.ticks.map((tick) => (
          <i
            key={tick.turn}
            {...identify(tick.turn)}
            data-level={level?.(tick.turn)}
            data-preview={tick.turn === rail.preview || undefined}
            data-reading={tick.turn === rail.reading || undefined}
            style={{ top: tick.top, width: tickWidth?.(tick.turn) }}
          />
        ))}
        {!level && <b style={{ top: frame.head - frame.progress, height: frame.progress }} />}
        <span style={{ top: frame.head }} />
      </div>
      {rail.focus !== undefined && (
        <span aria-hidden="true" className="rail-focus" style={{ top: rail.focus }} />
      )}
      <input
        type="range"
        aria-orientation="vertical"
        aria-label={label}
        aria-valuetext={description ? `${number} · ${description}` : number}
        {...input}
      />
      {rail.preview !== undefined && (
        <div
          className="rail-peek"
          style={{ top, height: size }}
          data-compact={(compact && size < 104) || undefined}
        >
          <div className="rail-list">
            {preview.rows.map((row) => (
              <button
                key={row.index}
                type="button"
                tabIndex={-1}
                {...identify(row.index)}
                title={row.title}
                aria-label={
                  row.label === undefined
                    ? `${row.index + 1} · ${level ? `H${level(row.index)} · ` : ""}${row.text}`
                    : undefined
                }
                style={{
                  gridRow: row.index - turn + 2,
                  paddingInlineStart: level ? 10 + 4 * (level(row.index) - 1) : undefined,
                }}
                aria-current={row.index === turn || undefined}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => rail.commit(row.index)}
              >
                {row.label !== undefined && <span>{row.label}</span>}
                <span>{row.text}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      {children}
    </div>
  );
}
