import type { Annotation, ProjectId } from "@eevee/protocol";
import { type RefObject, useEffect } from "react";
import { draftStore } from "../composer/draft-store.ts";
import { getRoute, subscribeRoute } from "../router-store.ts";
import { available, mayFollowUp } from "./selection.ts";
import { editable, rememberCopy, selection } from "./use-selection.ts";

export function usePendingSelection({
  projectId,
  area,
  cancelPending,
  confirmPending,
  addFollowUp,
  onDrop,
}: {
  projectId: ProjectId;
  area: RefObject<HTMLTextAreaElement | null>;
  cancelPending: (projectId: ProjectId) => void;
  confirmPending: (projectId: ProjectId) => void;
  addFollowUp: (item: Annotation, range?: Range) => void;
  onDrop: () => void;
}) {
  useEffect(() => {
    const input = area.current;
    const store = draftStore(projectId);
    const drop = () => {
      if (selection.take(projectId)) onDrop();
    };
    const unsubscribe = subscribeRoute(drop);
    let composing = false;
    let typing = false;
    const unwatch = store.subscribe(() => {
      const current = selection.snapshot();
      if (!current) return;
      const state = store.snapshot();
      if (!available(state) || (!typing && !composing && state.draft !== current.draft)) drop();
    });
    function intent(event: Event) {
      if (event.target === input) selection.enter();
      else if (!(event.target instanceof Element && event.target.closest("[data-an-overlay]")))
        drop();
    }
    function keydown(event: KeyboardEvent) {
      if (
        !selection.snapshot() ||
        event.defaultPrevented ||
        event.repeat ||
        composing ||
        event.isComposing ||
        event.keyCode === 229 ||
        document.querySelector("dialog[open], [data-an-editor]")
      )
        return;
      const target = event.target instanceof Element ? event.target : null;
      if (
        target &&
        (target.closest('[role="menu"],[role="dialog"]') ||
          (target !== input && target.closest(editable)))
      )
        return;
      if (event.key === "Escape") {
        event.preventDefault();
        cancelPending(projectId);
      } else if (
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "i"
      ) {
        event.preventDefault();
        confirmPending(projectId);
      }
    }
    function followUp(text: string) {
      const current = selection.take(projectId);
      if (
        !current ||
        !mayFollowUp(current.draft) ||
        !text.trim() ||
        /^[/／]/.test(text) ||
        getRoute().projectId !== projectId
      )
        return;
      const state = store.snapshot();
      if (!available(state) || !state.draft.text || !mayFollowUp({ ...state.draft, text: "" }))
        return;
      addFollowUp(current.item, current.range);
    }
    function typed(message: Event) {
      if (message.target !== input) return;
      typing = false;
      if (!(message instanceof InputEvent) || message.isComposing || composing) return;
      if (message.inputType === "insertText") followUp(message.data ?? "");
      else drop();
    }
    function start() {
      composing = true;
    }
    function end(event: CompositionEvent) {
      composing = false;
      followUp(event.data);
    }
    const controller = new AbortController();
    const options = { signal: controller.signal };
    document.addEventListener("pointerdown", intent, { ...options, capture: true });
    document.addEventListener("focusin", intent, options);
    document.addEventListener("keydown", keydown, options);
    document.addEventListener("copy", rememberCopy, { ...options, capture: true });
    for (const name of ["copy", "cut", "paste", "drop"])
      document.addEventListener(name, drop, { ...options, capture: true });
    input?.addEventListener(
      "input",
      () => {
        typing = true;
      },
      options,
    );
    document.addEventListener("input", typed, options);
    input?.addEventListener("compositionstart", start, options);
    input?.addEventListener("compositionend", end, options);
    window.addEventListener("pagehide", drop, options);
    return () => {
      controller.abort();
      unwatch();
      unsubscribe();
      drop();
    };
  }, [projectId, area, cancelPending, confirmPending, addFollowUp, onDrop]);
}
