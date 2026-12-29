import {
  type Annotation,
  deepEqualJson,
  formatEeveeRef,
  isAnnotation,
  type ProjectId,
} from "@eevee/protocol";
import { type Draft, hasContent } from "../composer/draft-model.ts";
import type { DraftStore } from "../composer/draft-store.ts";
import { entryNumber } from "../lib/annotation-route.ts";

type State = ReturnType<DraftStore["snapshot"]>;
export type Preview = {
  projectId: ProjectId;
  owner: symbol;
  item: Annotation;
  clear: () => void;
  draft: Draft;
};

export function available({ draft, loading, sending, outbox, compact }: State) {
  return !loading && !sending && !outbox && !compact && !draft.submission && !draft.returned;
}

export function mayFollowUp(draft: Draft) {
  return !draft.text && !hasContent(draft);
}

export function createSelection() {
  const listeners = new Set<() => void>();
  let pending: Preview | undefined;
  let inComposer = false;
  function update(next?: Preview) {
    if (pending === next) return;
    pending = next;
    inComposer = false;
    for (const notify of listeners) notify();
  }
  return {
    snapshot: () => pending,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    offer(projectId: ProjectId, owner: symbol, item: Annotation, clear: () => void, state: State) {
      const { draft } = state;
      if (
        !available(state) ||
        !item.source ||
        !isAnnotation(item) ||
        draft.annotations.some((entry) => deepEqualJson(entry, item))
      )
        return update();
      if (pending?.owner === owner && deepEqualJson(pending.item, item)) return;
      update({ projectId, owner, item, clear, draft });
    },
    enter() {
      inComposer = true;
    },
    release(owner: symbol) {
      if (pending?.owner === owner && !inComposer) update();
    },
    take(projectId: ProjectId) {
      const current = pending;
      if (current?.projectId !== projectId) return;
      update();
      return current;
    },
  };
}

export function historyAnnotation(data: DOMStringMap, excerpt: string): Annotation | undefined {
  const entryId = entryNumber(data.entryId);
  const conversationId = entryNumber(data.conversationId);
  if (!entryId || !conversationId) return;
  let key = `${entryId}:0`;
  if (data.toolPart) {
    const { toolCallId, toolModelIndex } = data;
    if (!toolCallId || !toolModelIndex || !/^\d+$/.test(toolModelIndex)) return;
    key = `tool:${entryId}:${toolModelIndex}:${toolCallId}`;
  }
  return {
    source: { kind: "message", conversationId, key },
    replyTo: formatEeveeRef({ kind: "message", entryId }),
    excerpt,
  };
}
