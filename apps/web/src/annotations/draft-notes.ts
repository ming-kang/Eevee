import { type Annotation, isAnnotation } from "@eevee/protocol";
import { editQuote, removeQuote } from "../composer/back-layer-model.ts";
import type { DraftStore } from "../composer/draft-store.ts";
import { available } from "./selection.ts";

function cleanFeedback(note: string): string | undefined {
  const text = note
    .replace(/\r\n?/g, "\n")
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" || c === "\t" ? c : ""))
    .trim();
  return text || undefined;
}

function withFeedback(item: Annotation, note: string): Annotation | undefined {
  const { feedback: _feedback, ...rest } = item;
  const feedback = cleanFeedback(note);
  const next: Annotation = feedback ? { ...rest, feedback } : rest;
  return isAnnotation(next) ? next : undefined;
}

export function addDraftNote(
  store: DraftStore,
  item: Annotation,
  note: string,
): Annotation | undefined {
  if (!available(store.snapshot())) return undefined;
  const entry = withFeedback(item, note);
  if (!entry) return undefined;
  store.change((draft) => ({ ...draft, annotations: [...draft.annotations, entry] }));
  if (!store.snapshot().draft.annotations.includes(entry)) return undefined;
  store.flush();
  return entry;
}

export function replaceDraftFeedback(store: DraftStore, target: Annotation, note: string): boolean {
  const state = store.snapshot();
  if (!available(state) || !state.draft.annotations.includes(target)) return false;
  store.change((draft) => editQuote(draft, target, cleanFeedback(note) ?? ""));
  store.flush();
  return true;
}

export function removeDraftAnnotation(store: DraftStore, target: Annotation): void {
  const state = store.snapshot();
  if (!available(state) || !state.draft.annotations.includes(target)) return;
  store.change((draft) => removeQuote(draft, target).next);
  store.flush();
}
