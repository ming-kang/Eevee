import type { Annotation, ProjectId } from "@eevee/protocol";
import { useEffect, useEffectEvent, useLayoutEffect } from "react";
import { draftStore } from "../composer/draft-store.ts";
import { createCopyGuard, createSelection } from "./selection.ts";

export const selection = createSelection();
export const editable =
  'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]';

const copyGuard = createCopyGuard();

function elementOf(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

function selectedRange() {
  const current = window.getSelection();
  if (current?.rangeCount === 1 && !current.isCollapsed) return current.getRangeAt(0);
}

export function rememberCopy() {
  copyGuard.remember(selectedRange());
}

export function useFileSelection(projectId: ProjectId, item: Annotation, clear: () => void) {
  const dismiss = useEffectEvent(clear);
  useLayoutEffect(() => {
    const range = selectedRange();
    if (range && copyGuard.has(range)) return;
    if (range && elementOf(range.commonAncestorContainer)?.closest("[data-an-overlay]")) return;
    const owner = Symbol();
    selection.offer(
      projectId,
      owner,
      item,
      dismiss,
      draftStore(projectId).snapshot(),
      range?.cloneRange(),
    );
    return () => selection.release(owner);
  }, [projectId, item]);
}

export function useTextSelection(
  projectId: ProjectId,
  read: (root: Element, excerpt: string, range: Range) => Annotation | undefined,
) {
  const extract = useEffectEvent(read);
  useEffect(() => {
    const owner = Symbol();
    let pointerSelecting = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function change() {
      if (pointerSelecting) {
        selection.release(owner);
        return;
      }
      if (
        document.activeElement?.closest(editable) ||
        document.querySelector("dialog[open]") ||
        document.querySelector("[data-an-editor]")
      ) {
        selection.release(owner);
        return;
      }
      const selected = window.getSelection();
      const range = selected?.rangeCount === 1 && !selected.isCollapsed && selected.getRangeAt(0);
      if (!range) {
        copyGuard.reset();
        selection.release(owner);
        return;
      }
      if (copyGuard.has(range)) {
        selection.release(owner);
        return;
      }
      const element = elementOf(range.commonAncestorContainer);
      if (!element || element.closest("[data-an-overlay]")) {
        selection.release(owner);
        return;
      }
      const excerpt = selected.toString().trim();
      const item = excerpt && extract(element, excerpt, range);
      if (!item) {
        selection.release(owner);
        return;
      }
      selection.offer(
        projectId,
        owner,
        item,
        () => window.getSelection()?.removeAllRanges(),
        draftStore(projectId).snapshot(),
        range.cloneRange(),
      );
    }
    function scheduleChange() {
      clearTimeout(timer);
      timer = setTimeout(change, 0);
    }
    function onPointerDown(event: PointerEvent) {
      if (event.button !== 0) return;
      pointerSelecting = true;
      if (!(event.target instanceof Element && event.target.closest("[data-an-overlay]")))
        selection.release(owner);
    }
    function onPointerEnd() {
      if (!pointerSelecting) return;
      pointerSelecting = false;
      scheduleChange();
    }
    document.addEventListener("selectionchange", changeListener);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerEnd, true);
    window.addEventListener("pointercancel", onPointerEnd, true);
    window.addEventListener("mouseup", onPointerEnd, true);
    function changeListener() {
      change();
    }
    return () => {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", changeListener);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerEnd, true);
      window.removeEventListener("pointercancel", onPointerEnd, true);
      window.removeEventListener("mouseup", onPointerEnd, true);
      selection.release(owner);
    };
  }, [projectId]);
}
