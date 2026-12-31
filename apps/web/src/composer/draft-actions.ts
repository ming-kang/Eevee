import { type Annotation, isAnnotation, type ProjectId } from "@eevee/protocol";
import { runAction } from "../lib/workbench-actions.ts";
import { getRoute } from "../router-store.ts";
import { errorToast } from "../ui/index.ts";
import { addText, type Draft } from "./draft-model.ts";
import { draftStore } from "./draft-store.ts";
import { labels } from "./labels.ts";

function append(projectId: ProjectId, edit: (draft: Draft) => Draft | undefined) {
  const store = draftStore(projectId);
  const { draft, loading } = store.snapshot();
  const t = labels[document.documentElement.lang === "en" ? "en" : "zh-CN"];
  const next = edit(draft);
  if (!next || loading || draft.returned) {
    errorToast(t.invalid, loading ? t.restoring : draft.returned ? t.finishEdit : t.invalidText);
    return;
  }
  store.change(() => next);
  store.flush();
  if (getRoute().projectId === projectId) {
    store.focus(true);
    runAction("focus-composer");
  }
  return next;
}

export function addAnnotation(
  projectId: ProjectId,
  annotation: Annotation,
): Annotation | undefined {
  return append(projectId, (draft) =>
    isAnnotation(annotation)
      ? { ...draft, annotations: [...draft.annotations, structuredClone(annotation)] }
      : undefined,
  )?.annotations.at(-1);
}

export function fillDraft(projectId: ProjectId, text: string): void {
  append(projectId, (draft) => addText(draft, text));
}
