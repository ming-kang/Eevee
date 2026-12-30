import type { ProjectId, RouterTurn } from "@eevee/protocol";
import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { type Locale, pickLabel, useLocale } from "../i18n.ts";
import { ReadingRail } from "../reading-rail/ReadingRail.tsx";
import { type Position, type ProgressAnchor, progressAt } from "../reading-rail/scale.ts";
import { type Choice, useRail } from "../reading-rail/use-rail.ts";
import { getRoute } from "../router-store.ts";
import { useTurnIndex, useTurnPreview } from "./use-turns.ts";

function promptText(locale: Locale, row: RouterTurn) {
  return (
    [row.preview, row.imageCount && `${pickLabel(locale, "图片", "Images")} × ${row.imageCount}`]
      .filter(Boolean)
      .join(" · ") || pickLabel(locale, "附件", "Attachment")
  );
}

type Props = {
  projectId: ProjectId;
  conversationId: number;
  latestEntryId?: number;
  active: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  jumpToEntry: (entryId: number) => void;
};

type Window = NonNullable<ReturnType<typeof useTurnIndex>>;

export function TurnRail(props: Props) {
  return props.active ? (
    <Conversation key={`${props.projectId}:${props.conversationId}`} {...props} />
  ) : null;
}

function Conversation(props: Props) {
  const data = useTurnIndex(props);
  return data && <Track key={data.page.firstEntryId} {...props} {...data} />;
}

function useProgress(view: Window["view"], reading?: Position) {
  const previous = useRef<{ view: Window["view"]; position: Position } | undefined>(undefined);
  const [anchor, setAnchor] = useState<ProgressAnchor>();
  const position = reading && progressAt(reading, anchor);
  useLayoutEffect(() => {
    if (!position || !reading) return;
    const prior = previous.current;
    if (
      prior &&
      prior.view !== view &&
      prior.position.turn === reading.turn &&
      prior.position.ratio > 0 &&
      prior.position.ratio < 1 &&
      reading.ratio > 0 &&
      reading.ratio < 1
    ) {
      if (prior.position.ratio !== position.ratio)
        setAnchor({ ...prior.position, measured: reading.ratio });
    } else if (
      anchor &&
      (anchor.turn !== position.turn || reading.ratio === 0 || reading.ratio === 1)
    )
      setAnchor(undefined);
    previous.current = { view, position };
  }, [view, position, reading, anchor]);
  return position;
}

function Track({
  projectId,
  conversationId,
  jumpToEntry,
  map,
  page,
  top,
  view,
  accept,
}: Props & Window) {
  const locale = useLocale();
  const [choice, choose] = useState<
    Choice & { pending?: { route: ReturnType<typeof getRoute>; top: number } }
  >();
  const [pin, setPin] = useState<number>();
  const landed = useRef(false);
  const { total, slots } = map;
  const { position: reading, pinned } = map.read(top, pin);
  const position = useProgress(view, reading);
  const height = view.height - 42;

  const compact = height < 300 || view.width < 390;
  const rail = useRail(
    { total, height, compact, position },
    {
      choice,
      choose,
      pending: !!choice?.pending,
      commit: (turn) => choose({ turn, pending: { route: getRoute(), top } }),
    },
  );
  const { reset } = rail;
  const { entries, row, preview, error } = useTurnPreview(
    { projectId, conversationId },
    page,
    choice?.turn,
    compact ? 3 : 5,
    !!choice?.pending,
  );

  useLayoutEffect(() => {
    if (pinned) landed.current = true;
    else if (landed.current) {
      landed.current = false;
      setPin(undefined);
    }
  }, [pinned]);

  useLayoutEffect(() => {
    void top;
    reset();
  }, [top, reset]);
  useLayoutEffect(() => {
    if (!choice?.pending) return;
    if (
      !position ||
      choice.pending.route !== getRoute() ||
      choice.pending.top !== top ||
      choice.turn >= total
    )
      return reset();
    if (error) return choose({ turn: choice.turn });
    const slot = slots.get(choice.turn);
    const entryId =
      slot?.entryId ?? row?.entryId ?? (choice.turn === 0 ? page.firstEntryId : undefined);
    if (entryId) {
      reset();
      landed.current = false;
      if (row && preview?.rows.includes(row)) accept(preview);
      setPin(choice.turn);
      jumpToEntry(entryId);
    }
  }, [
    choice,
    error,
    slots,
    row,
    preview,
    accept,
    jumpToEntry,
    page.firstEntryId,
    reset,
    total,
    position,
    top,
  ]);

  const waiting = error ?? pickLabel(locale, "加载中…", "Loading…");
  return (
    <ReadingRail
      className="turn-rail"
      rail={rail}
      label={pickLabel(locale, "对话轮次", "Conversation turns")}
      description={choice ? (row ? promptText(locale, row) : waiting) : undefined}
      preview={{
        meta: row && (
          <time>
            {new Date(row.at).toLocaleString(locale, {
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            })}
          </time>
        ),
        rows: entries.map(({ turn, row }) => ({
          index: turn,
          label: String(turn + 1),
          text: row ? promptText(locale, row) : waiting,
        })),
      }}
    />
  );
}
