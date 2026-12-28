import type { ProjectId, RouterTurnsPage } from "@eevee/protocol";
import { useEffectEvent, useLayoutEffect, useMemo, useState } from "react";
import { api } from "./api.ts";
import { entryIdFromKey } from "./transcript-history.ts";
import type { TurnPreview } from "./turn-rail-core.ts";
import {
  type Choice,
  loadedTurnStart,
  loadTurnWindow,
  PREVIEW_LIMIT,
  previewRequest,
  turnForEntry,
  turnScale,
} from "./turn-rail-track.ts";

export type RouterRail = {
  projectId: ProjectId;
  conversationId: number;
  latestEntryId?: number;
  contiguous?: boolean;
};
export type ScrollRange = { start: number; end: number };
export type Viewport = { height: number; index: number; range?: ScrollRange };

export function useTurnWindow(
  router: RouterRail | undefined,
  local: readonly TurnPreview[],
  { index, height, range }: Viewport,
  choice?: Choice,
) {
  const [reading, setReading] = useState<RouterTurnsPage>();
  const [preview, setPreview] = useState<RouterTurnsPage>();
  const [pending, setPending] = useState<Choice>();
  const [failed, setFailed] = useState<Choice>();
  const { projectId, conversationId } = router ?? {};
  const entryId = entryIdFromKey(local[index]?.key ?? "") ?? router?.latestEntryId;
  const latest = entryIdFromKey(local.at(-1)?.key ?? "") ?? entryId;
  const nearby = preview?.firstEntryId === reading?.firstEntryId ? preview : undefined;
  const start =
    reading && loadedTurnStart(reading, latest, router?.contiguous ? local.length : undefined);
  const position =
    start !== undefined
      ? start + index
      : reading && entryId
        ? turnForEntry(reading, entryId)
        : undefined;
  const alternative = nearby && entryId ? turnForEntry(nearby, entryId) : undefined;
  const covered = position !== undefined && reading && latest && reading.through >= latest;
  if (reading && position !== undefined && reading.focus !== position) {
    setReading({ ...reading, focus: position });
  }

  useLayoutEffect(() => {
    if (!projectId || !entryId || covered) return;
    if (nearby && alternative !== undefined && latest && nearby.through >= latest) {
      setReading(nearby);
      return;
    }
    return loadTurnWindow(
      (signal) => api.getRouterTurns(projectId, { entryId }, signal),
      (page) => setReading(page?.conversationId === conversationId ? page : undefined),
      80,
    );
  }, [projectId, conversationId, entryId, latest, covered, nearby, alternative]);

  const loaded = useMemo(
    () => new Map(local.map((row) => [entryIdFromKey(row.key), row])),
    [local],
  );
  const rowAt = (turn: number) =>
    reading?.rows.find((row) => row.turn === turn) ?? nearby?.rows.find((row) => row.turn === turn);
  function at(turn: number): TurnPreview | undefined {
    if (!router) return local[turn];
    if (start !== undefined && turn >= start) return local[turn - start];
    const row = rowAt(turn);
    if (!row) return;
    return (
      loaded.get(row.entryId) ?? {
        key: `${row.entryId}:0`,
        question: row.preview,
        imageCount: row.imageCount,
        answer: "",
      }
    );
  }
  const active = router ? (position ?? alternative ?? reading?.focus ?? 0) : index;
  const total = router ? (entryId && reading?.total) || 0 : local.length;
  const scale = total >= 4 ? turnScale(total, height, range ? active : undefined) : undefined;
  const turn = choice?.turn ?? active;
  const selected = at(turn);
  const firstEntryId = reading?.firstEntryId;
  const key = selected?.key ?? (turn === 0 && firstEntryId ? `${firstEntryId}:0` : undefined);
  const visible = choice && scale ? scale.preview(turn) : [];
  const rows = visible.map((turn) => ({ turn, row: at(turn) }));
  const missing = choice?.jump ? !key : rows.some(({ row }) => !row);
  const request =
    choice && choice !== failed && missing ? previewRequest(choice, visible, pending) : undefined;
  if (request !== pending) setPending(request);
  const receive = useEffectEvent((page?: RouterTurnsPage) => {
    if (
      page &&
      page.conversationId === conversationId &&
      page.firstEntryId === firstEntryId &&
      page.focus === request?.turn &&
      visible.every((turn) => page.rows.some((row) => row.turn === turn))
    )
      setPreview(page);
    else setFailed(choice);
  });
  useLayoutEffect(() => {
    if (!projectId || !firstEntryId || !request) return;
    return loadTurnWindow(
      (signal) =>
        api.getRouterTurns(projectId, { turn: request.turn, limit: PREVIEW_LIMIT }, signal),
      receive,
      request.jump ? 0 : 50,
    );
  }, [projectId, firstEntryId, request]);

  return { active, total, turn, scale, selected, rows, key, failed: !!choice && choice === failed };
}
