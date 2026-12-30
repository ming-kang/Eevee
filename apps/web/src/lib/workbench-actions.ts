import { useEffectEvent, useLayoutEffect } from "react";

export type WorkbenchAction =
  | "commands"
  | "quick-open"
  | "toggle-chat"
  | "show-chat"
  | "toggle-sidebar"
  | "show-sidebar"
  | "file-search"
  | "find-file-content"
  | "new-project"
  | "reopen-tab"
  | "focus-composer";

const actions = new EventTarget();

export function runAction(action: WorkbenchAction) {
  if (action === "file-search") actions.dispatchEvent(new Event("show-sidebar"));
  if (action === "focus-composer") actions.dispatchEvent(new Event("show-chat"));
  return !actions.dispatchEvent(new Event(action, { cancelable: true }));
}

export function onAction(action: WorkbenchAction, handler: (event: Event) => void) {
  actions.addEventListener(action, handler);
  return () => actions.removeEventListener(action, handler);
}

export function useAction(action: WorkbenchAction, handler: (event: Event) => void, active = true) {
  const run = useEffectEvent(handler);
  useLayoutEffect(() => {
    if (active) return onAction(action, (event) => run(event));
  }, [action, active]);
}
