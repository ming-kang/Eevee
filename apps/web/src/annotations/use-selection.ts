import type { Annotation, ProjectId } from "@eevee/protocol";
import { useEffect, useEffectEvent, useLayoutEffect } from "react";
import { draftStore } from "../composer/draft-store.ts";
import { createSelection } from "./selection.ts";

export const selection = createSelection();
export const editable =
  'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]';

const copied = new WeakSet<Range>();

function selectedRange() {
  const current = window.getSelection();
  if (current?.rangeCount === 1 && !current.isCollapsed) return current.getRangeAt(0);
}

export function rememberCopy() {
  const range = selectedRange();
  if (range) copied.add(range);
}

export function useFileSelection(projectId: ProjectId, item: Annotation, clear: () => void) {
  const dismiss = useEffectEvent(clear);
  useLayoutEffect(() => {
    const range = selectedRange();
    if (range && copied.has(range)) return;
    const owner = Symbol();
    selection.offer(projectId, owner, item, dismiss, draftStore(projectId).snapshot());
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
    function change() {
      if (document.activeElement?.closest(editable) || document.querySelector("dialog[open]"))
        return;
      const selected = window.getSelection();
      const range = selected?.rangeCount === 1 && !selected.isCollapsed && selected.getRangeAt(0);
      if (!range || copied.has(range)) return selection.release(owner);
      const node = range.commonAncestorContainer;
      const element = node instanceof Element ? node : node.parentElement;
      const excerpt = selected.toString().trim();
      const item = element && excerpt && extract(element, excerpt, range);
      if (!item) return selection.release(owner);
      selection.offer(
        projectId,
        owner,
        item,
        () => selected.removeAllRanges(),
        draftStore(projectId).snapshot(),
      );
    }
    document.addEventListener("selectionchange", change);
    return () => {
      document.removeEventListener("selectionchange", change);
      selection.release(owner);
    };
  }, [projectId]);
}
