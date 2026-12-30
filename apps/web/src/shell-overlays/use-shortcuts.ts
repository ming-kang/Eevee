import { useEffect, useEffectEvent, useRef } from "react";
import { runAction } from "../lib/workbench-actions.ts";
import type { ProjectRoute, RouteState } from "../route.ts";
import { getRoute, navigate, subscribeRoute } from "../router-store.ts";
import {
  adjacentHistoryOriginKey,
  captureHistoryOrigin,
  type HistoryReturnOrigin,
} from "./history-return.ts";
import { shortcutFor } from "./shortcuts.ts";

const HISTORY_FIELD = "[data-history-search]";
const EDITABLE =
  'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]';
const PANE = ".ct-panel,.ft-panel,main";

function focusSearch(selector: string) {
  const input = document.querySelector<HTMLInputElement>(selector);
  if (!input?.getClientRects().length || input.disabled || input.closest("[inert]")) return false;
  input.focus({ preventScroll: true });
  input.select();
  return true;
}

export function searchConversation(route: ProjectRoute, query?: string) {
  navigate({ projectId: route.projectId, view: "history", q: query });
  const destination = getRoute();
  requestAnimationFrame(() => {
    if (getRoute() === destination && !document.querySelector("dialog[open]"))
      focusSearch(HISTORY_FIELD);
  });
}

export function useShortcuts(route: RouteState, showHelp: () => void) {
  const lastPane = useRef<Element | null>(null);
  const resume = useRef<
    { route: ProjectRoute; trigger: Element | null; origin?: HistoryReturnOrigin } | undefined
  >(undefined);

  function find(route: ProjectRoute, target: Element | null) {
    const pane = target === document.body ? lastPane.current : target?.closest(PANE);
    if (target?.closest(EDITABLE) && !target.closest(".cmp-root,.fp-find")) return false;
    if (pane?.getClientRects().length && !pane.closest("[inert]")) {
      if (pane.matches(".ct-panel")) {
        const navigation: Navigation | undefined = window.navigation;
        const trigger = document.activeElement;
        const before = navigation?.currentEntry;
        const alreadyInHistory = route.view === "history" || getRoute().view === "history";
        resume.current = { route, trigger };
        searchConversation(route);
        const origin = captureHistoryOrigin(alreadyInHistory, before, navigation?.currentEntry);
        if (origin) resume.current = { route, trigger, origin };
        return true;
      }
      if (pane.matches(".ft-panel")) {
        runAction("file-search");
        return true;
      }
    }
    if (route.view === "file") {
      const reader = document.querySelector("main.app-center");
      if (!reader?.getClientRects().length || reader.closest("[inert]")) return false;
      return (target === document.body || pane === reader) && runAction("find-file-content");
    }
    if (route.view === "history") return focusSearch(HISTORY_FIELD);
    if (route.view === "tasks") return focusSearch(".tk-search input");
    if (route.view === "board") return focusSearch(".bd-search input");
    return false;
  }

  const press = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.getModifierState("AltGraph")
    )
      return;
    const target = event.target instanceof Element ? event.target : document.activeElement;
    const typing = Boolean(target?.closest(EDITABLE) || document.activeElement?.closest(EDITABLE));
    const modal = Boolean(
      document.querySelector("dialog[open]") || target?.closest('[role="dialog"],[role="menu"]'),
    );
    if (
      event.key === "Escape" &&
      !modal &&
      !event.repeat &&
      target?.matches(HISTORY_FIELD) &&
      resume.current
    ) {
      const { route: original, trigger, origin } = resume.current;
      resume.current = undefined;
      if (route.projectId === original.projectId && route.view === "history") {
        event.preventDefault();
        const navigation: Navigation | undefined = window.navigation;
        const targetKey =
          origin && navigation
            ? adjacentHistoryOriginKey(origin, navigation.entries(), navigation.currentEntry)
            : undefined;
        const focusTrigger = () => {
          if (trigger instanceof HTMLElement && trigger.isConnected)
            trigger.focus({ preventScroll: true });
        };
        const replaceSearch = () => {
          if (getRoute() !== route) return;
          navigate(original, { replace: true });
          focusTrigger();
        };
        if (!targetKey || !navigation) return replaceSearch();
        void navigation.traverseTo(targetKey).finished?.then(
          () => {
            if (navigation.currentEntry?.key === targetKey) focusTrigger();
          },
          (error: unknown) => {
            if (!(error instanceof DOMException && error.name === "AbortError")) replaceSearch();
          },
        );
      }
      return;
    }
    const action = shortcutFor(event, typing, modal);
    if (!action) return;
    const { projectId } = route;
    if (action === "commands" || action === "quickOpen") {
      if (action === "quickOpen" && !projectId) return;
      event.preventDefault();
      runAction(action === "commands" ? "commands" : "quick-open");
    } else if (action === "help") {
      event.preventDefault();
      showHelp();
    } else if (action === "settings") {
      event.preventDefault();
      navigate({ projectId, view: "settings", section: "appearance" });
    } else if (projectId) {
      if (action === "find") {
        if (find(route, target)) event.preventDefault();
        return;
      }
      event.preventDefault();
      if (action === "board") navigate({ projectId, view: "board" });
      else
        runAction(
          (
            {
              files: "file-search",
              composer: "focus-composer",
              sidebar: "toggle-sidebar",
              chat: "toggle-chat",
            } as const
          )[action],
        );
    }
  });

  useEffect(() => {
    function remember(event: Event) {
      if (event.target instanceof Element) {
        const pane = event.target.closest(PANE);
        if (pane) lastPane.current = pane;
      }
    }
    const release = subscribeRoute(() => {
      const route = getRoute();
      if (route.view !== "history" || route.projectId !== resume.current?.route.projectId)
        resume.current = undefined;
      if (!lastPane.current?.isConnected) lastPane.current = null;
    });
    const types = ["pointerdown", "wheel", "focusin"];
    for (const type of types) window.addEventListener(type, remember, { passive: true });
    window.addEventListener("keydown", press);
    return () => {
      release();
      for (const type of types) window.removeEventListener(type, remember);
      window.removeEventListener("keydown", press);
    };
  }, []);
}
