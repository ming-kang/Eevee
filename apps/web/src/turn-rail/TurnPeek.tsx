import type { RouterTurn } from "@eevee/protocol";
import { type Locale, pickLabel, useLocale } from "../i18n.ts";
import { clamp } from "./scale.ts";

export function promptText(locale: Locale, row: RouterTurn) {
  return (
    [row.preview, row.imageCount && `${pickLabel(locale, "图片", "Images")} × ${row.imageCount}`]
      .filter(Boolean)
      .join(" · ") || pickLabel(locale, "附件", "Attachment")
  );
}

type Props = {
  entries: { turn: number; row?: RouterTurn }[];
  turn: number;
  total: number;
  location: number;
  height: number;
  compact: boolean;
  error?: string;
  select: (turn: number) => void;
};

export function TurnPeek({
  entries,
  turn,
  total,
  location,
  height,
  compact,
  error,
  select,
}: Props) {
  const locale = useLocale();
  const current = entries.find((item) => item.turn === turn)?.row;
  const size = Math.min(height - 4, 36 + entries.length * (compact ? 38 : 48));
  const top = clamp(location - size / 2 - 12, 2, height - size - 2);
  return (
    <div
      className="turn-rail-peek"
      style={{ top, height: size }}
      data-compact={compact || undefined}
    >
      <div className="turn-rail-list">
        <div className="turn-rail-meta">
          <span>
            {turn + 1} / {total}
          </span>
          {current && (
            <time>
              {new Date(current.at).toLocaleString(locale, {
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              })}
            </time>
          )}
        </div>
        {entries.map(({ turn: index, row }) => (
          <button
            key={index}
            type="button"
            tabIndex={-1}
            data-turn={index}
            aria-current={index === turn ? "true" : undefined}
            data-far={Math.abs(index - turn) > 1 || undefined}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => select(index)}
          >
            <span>{index + 1}</span>
            <span>
              {row ? promptText(locale, row) : (error ?? pickLabel(locale, "加载中…", "Loading…"))}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
