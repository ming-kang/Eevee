import { isHistoryMessage, type TreeRow } from "@eevee/protocol";
import { composing } from "../../composer/input-model.ts";
import { snippet } from "./history.ts";

export function referenceId(query: string) {
  const id = Number(/^(?:eevee:)?m-([1-9]\d*)$/.exec(query.trim())?.[1]);
  return Number.isSafeInteger(id) ? id : undefined;
}

export function linkCandidates(rows: readonly TreeRow[], target: number, exact?: number) {
  return rows.filter(
    (row) =>
      isHistoryMessage(row) &&
      row.entryId !== target &&
      (exact === undefined || exact === row.entryId),
  );
}

export function linkPreview(row: TreeRow, terms: readonly string[]) {
  return snippet(row, terms, 46) || row.files?.[0]?.name || row.imageRefs?.[0]?.alt;
}

type Key = Pick<KeyboardEvent, "key" | "keyCode" | "ctrlKey" | "metaKey" | "isComposing">;

export function editorShortcut(event: Key, activeComposition: boolean, choosing: boolean) {
  if (composing(event, activeComposition)) return;
  if (event.key === "Escape") return choosing ? "close" : "park";
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) return "save";
}
