import type { Annotation, QueuedConversationInput } from "@eevee/protocol";
import type { Draft, Returned } from "./draft-model.ts";

export function draftGroups(
  inbox: readonly QueuedConversationInput[],
  restored: readonly Returned[],
  editing?: number,
  sending?: number,
) {
  const reserved = new Set(restored.map((item) => item.id));
  const available = (item: { id: number }) => item.id !== editing && item.id !== sending;
  return {
    queued: inbox.filter((item) => available(item) && !reserved.has(item.id)),
    saved: restored.filter(available),
  };
}

const ids = new WeakMap<Annotation, number>();
let serial = 0;
export function quoteKey(item: Annotation) {
  const id = ids.get(item) ?? ++serial;
  ids.set(item, id);
  return id;
}

export function editQuote(draft: Draft, item: Annotation, feedback: string): Draft {
  const index = draft.annotations.indexOf(item);
  if (index < 0 || (item.feedback ?? "") === feedback) return draft;
  const updated: Annotation = { ...item, feedback };
  if (!feedback) delete updated.feedback;
  ids.set(updated, quoteKey(item));
  return {
    ...draft,
    annotations: draft.annotations.with(index, updated),
  };
}

export function removeQuote(draft: Draft, item: Annotation) {
  const annotations = draft.annotations.filter((entry) => entry !== item);
  return {
    next: { ...draft, annotations },
    undo: (current: Draft) =>
      current.annotations === annotations
        ? { ...current, annotations: draft.annotations }
        : current,
  };
}
