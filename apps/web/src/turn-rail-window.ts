import type { ProjectId, RouterTurnsPage } from "@eevee/protocol";
import { useLayoutEffect, useMemo, useState } from "react";
import { api } from "./api.ts";
import { entryIdFromKey } from "./transcript-history.ts";
import type { TurnPreview } from "./turn-rail-core.ts";
import { loadedTurnStart, loadTurnWindow, turnForEntry } from "./turn-rail-track.ts";

export type RouterRail = {
  projectId: ProjectId;
  conversationId: number;
  latestEntryId?: number;
  contiguous?: boolean;
};
export type Choice = { turn: number; jump?: boolean };

export function useTurnWindow(
  router: RouterRail | undefined,
  local: readonly TurnPreview[],
  index: number,
  choice?: Choice,
) {
  const [reading, setReading] = useState<RouterTurnsPage>();
  const [preview, setPreview] = useState<RouterTurnsPage>();
  const [failed, setFailed] = useState<Choice>();
  const { projectId, conversationId } = router ?? {};
  const entryId = entryIdFromKey(local[index]?.key ?? "") ?? router?.latestEntryId;
  const latest = entryIdFromKey(local.at(-1)?.key ?? "") ?? entryId;
  const nearby = preview?.firstEntryId === reading?.firstEntryId ? preview : undefined;
  const start =
    reading && loadedTurnStart(reading, latest, router?.contiguous ? local.length : undefined);
  const active =
    start !== undefined
      ? start + index
      : reading && entryId
        ? turnForEntry(reading, entryId)
        : undefined;
  const alternative = nearby && entryId ? turnForEntry(nearby, entryId) : undefined;
  const covered = active !== undefined && reading && latest && reading.through >= latest;
  if (reading && active !== undefined && reading.focus !== active) {
    setReading({ ...reading, focus: active });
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
  const key =
    choice &&
    (at(choice.turn)?.key ??
      (choice.turn === 0 && reading?.firstEntryId ? `${reading.firstEntryId}:0` : undefined));
  const firstEntryId = reading?.firstEntryId;
  const missing = choice && !at(choice.turn) && !(choice.jump && key);
  useLayoutEffect(() => {
    if (!projectId || !firstEntryId || !missing || !choice) return;
    return loadTurnWindow(
      (signal) => api.getRouterTurns(projectId, { turn: choice.turn }, signal),
      (page) => {
        if (
          page &&
          page.conversationId === conversationId &&
          page.firstEntryId === firstEntryId &&
          page.focus === choice.turn
        )
          setPreview(page);
        else setFailed(choice);
      },
      choice.jump ? 0 : 130,
    );
  }, [projectId, conversationId, firstEntryId, missing, choice]);

  return {
    active: router ? (active ?? alternative ?? reading?.focus ?? 0) : index,
    total: router ? (entryId && reading?.total) || 0 : local.length,
    failed: !!choice && choice === failed,
    at,
    key,
  };
}
