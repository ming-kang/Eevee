import { ArrowDown } from "lucide-react";
import { type CSSProperties, useLayoutEffect, useState } from "react";
import { pickLabel, useLocale } from "../i18n.ts";
import { previewTurns } from "../reading-rail/browse.ts";
import { ReadingRail } from "../reading-rail/ReadingRail.tsx";
import { clamp } from "../reading-rail/scale.ts";
import { type Choice, useRail } from "../reading-rail/use-rail.ts";
import { type HeadingItem, headingDisplayText } from "./headings.ts";
import type { RailSize, ReadingPosition } from "./use-headings.ts";
import "./heading-outline.css";

type Props = {
  items: readonly HeadingItem[];
  reading: ReadingPosition;
  size: RailSize;
  onJump: (index: number) => void;
  onJumpEnd: () => void;
};

export function HeadingOutline({ items, reading, size, onJump, onJumpEnd }: Props) {
  const locale = useLocale();
  const [choice, choose] = useState<Choice>();
  const total = items.length;
  const height = Math.max(80, size.height - 44);
  const compact = height < 300 || size.width < 420;
  const position = { turn: reading.index, ratio: reading.ratio };
  function commit(index: number) {
    reset();
    onJump(index);
  }
  const rail = useRail({ total, height, compact, position }, { choice, choose, commit });
  const { reset, turn } = rail;
  useLayoutEffect(() => {
    void items;
    reset();
  }, [items, reset]);
  const item = items[turn];
  if (!item) return null;
  const indices = choice ? previewTurns(turn, total, compact ? 3 : 5) : [];
  const duplicate = item.duplicates > 1 ? `${item.occurrence}/${item.duplicates}` : undefined;
  const bottom = pickLabel(locale, "到文末", "Jump to bottom");
  return (
    <ReadingRail
      className="heading-outline"
      rail={rail}
      style={
        {
          right: size.right,
          "--peek-width": `${clamp(size.width - size.right - 44, 160, 320)}px`,
        } as CSSProperties
      }
      label={pickLabel(locale, "标题大纲", "Heading outline")}
      level={(index) => items[index]?.level ?? 2}
      description={[
        `H${item.level}`,
        duplicate && pickLabel(locale, `同名 ${duplicate}`, `duplicate ${duplicate}`),
        item.preview,
      ]
        .filter(Boolean)
        .join(" · ")}
      preview={{
        meta: (
          <span>
            H{item.level}
            {duplicate ? ` · ${duplicate}` : ""}
          </span>
        ),
        rows: indices.flatMap((index) => {
          const entry = items[index];
          if (!entry) return [];
          return {
            index,
            label: `H${entry.level}`,
            text: headingDisplayText(entry),
            title: entry.preview,
          };
        }),
      }}
    >
      <button
        type="button"
        className="heading-outline-bottom"
        aria-label={bottom}
        title={bottom}
        onClick={() => {
          reset();
          onJumpEnd();
        }}
      >
        <ArrowDown size={13} aria-hidden="true" />
      </button>
    </ReadingRail>
  );
}
