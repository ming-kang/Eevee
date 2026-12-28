import { type RefObject, useEffect, useEffectEvent } from "react";
import { matchesShortcut } from "./shortcuts.ts";

const PANES = ".workbench-center, .chat";
const VIEWS =
  ".summary-reader, .transcript-frame, [data-document-find], .history-tree, .task-reader";

let recentPane: WeakRef<Element> | undefined;
function rememberPane({ target }: Event) {
  if (!(target instanceof Element)) return;
  const pane = target.closest(PANES);
  if (pane && pane !== recentPane?.deref()) recentPane = new WeakRef(pane);
}
for (const name of ["focusin", "pointerdown", "wheel"]) {
  globalThis.window?.addEventListener(name, rememberPane, { capture: true, passive: true });
}

export function findTarget(root: Document, recent?: Element) {
  if (
    root.querySelector("dialog[open]") ||
    root.activeElement?.closest('[role="menu"], [role="dialog"]')
  )
    return;
  const focused = root.activeElement?.closest(PANES);
  const visible = Array.from(root.querySelectorAll<HTMLElement>(VIEWS)).filter(
    (view) => !view.closest("[hidden], [inert]") && view.clientHeight > 0,
  );
  return (
    visible.find((view) => focused?.contains(view)) ??
    visible.find((view) => recent?.contains(view)) ??
    visible[0]
  );
}

export function useFindShortcut(
  view: RefObject<HTMLElement | null>,
  enabled: boolean,
  open: () => void,
) {
  const run = useEffectEvent(open);
  useEffect(() => {
    if (!enabled) return;
    function shortcut(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        !matchesShortcut(event, "find")
      )
        return;
      if (!view.current || findTarget(document, recentPane?.deref()) !== view.current) return;
      event.preventDefault();
      run();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [view, enabled]);
}
