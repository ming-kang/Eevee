import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import {
  CHAT_DEFAULT,
  layoutKind,
  NAV_DEFAULT,
  nextPaneFocus,
  type PaneFocus,
  parseChatWidth,
  parseNavWidth,
  parseStoredCollapsed,
  resolveEffectivePanelWidths,
  revealPaneInFocus,
} from "./layout.ts";
import { readStorage, writeStorage } from "./storage.ts";

function usePreference<T>(
  key: string,
  parse: (value: string | null) => T,
  serialize: (value: T) => string,
) {
  const [value, setValue] = useState(() => parse(readStorage(key)));
  useEffect(() => {
    writeStorage(key, serialize(value));
  }, [key, serialize, value]);
  return [value, setValue] as const;
}

const widthString = String;
const collapsedString = (value: boolean) => (value ? "1" : "0");

function readScreen() {
  const viewportWidth = window.innerWidth;
  const coarsePointer = window.matchMedia("(pointer: coarse)").matches;
  return { viewportWidth, kind: layoutKind(viewportWidth, coarsePointer) };
}

export function useWorkbenchLayout() {
  const [{ viewportWidth, kind }, setScreen] = useState(readScreen);
  const [navWidth, setNavWidth] = usePreference("eevee:nav-width", parseNavWidth, widthString);
  const [chatWidth, setChatWidth] = usePreference("eevee:chat-width", parseChatWidth, widthString);
  const [navCollapsed, setNavCollapsed] = usePreference(
    "eevee:nav-collapsed",
    parseStoredCollapsed,
    collapsedString,
  );
  const [chatCollapsed, setChatCollapsed] = usePreference(
    "eevee:chat-collapsed",
    parseStoredCollapsed,
    collapsedString,
  );
  const [focusHidden, setFocusHidden] = useState<PaneFocus>(null);
  const [drag, setDrag] = useState<{ side: "left" | "right"; width: number }>();
  const mobile = kind === "mobile";
  const navOverlays = kind === "drawer" || kind === "compact";
  const chatOverlays = kind === "compact";
  const navDocked = kind === "wide";
  const chatDocked = kind === "wide" || kind === "drawer";
  const navHidden = navCollapsed || (focusHidden?.nav ?? false);
  const chatHidden = chatCollapsed || (focusHidden?.chat ?? false);
  const widths = resolveEffectivePanelWidths({
    viewportWidth,
    kind,
    navWidth: drag?.side === "left" ? drag.width : navWidth,
    chatWidth: drag?.side === "right" ? drag.width : chatWidth,
    navCollapsed: navHidden,
    chatCollapsed: chatHidden,
  });

  useEffect(() => {
    const pointer = window.matchMedia("(pointer: coarse)");
    const measure = () => setScreen(readScreen());
    window.addEventListener("resize", measure);
    pointer.addEventListener("change", measure);
    return () => {
      window.removeEventListener("resize", measure);
      pointer.removeEventListener("change", measure);
    };
  }, []);

  useLayoutEffect(() => {
    const { dataset } = document.documentElement;
    dataset.layout = kind;
    return () => {
      delete dataset.layout;
    };
  }, [kind]);

  const stopResize = useCallback(() => setDrag(undefined), []);
  const openChat = useCallback(() => {
    if (!chatDocked) return;
    setChatCollapsed(false);
    setFocusHidden((current) => revealPaneInFocus(current, "right"));
  }, [chatDocked, setChatCollapsed]);
  const closeChat = useCallback(() => {
    if (chatDocked) setChatCollapsed(true);
  }, [chatDocked, setChatCollapsed]);
  const openNav = useCallback(() => {
    setNavCollapsed(false);
    setFocusHidden((current) => revealPaneInFocus(current, "left"));
  }, [setNavCollapsed]);
  const closeNav = useCallback(() => setNavCollapsed(true), [setNavCollapsed]);
  const toggleFocus = useCallback(() => setFocusHidden((current) => nextPaneFocus(current)), []);

  const previewNav = useCallback((width: number) => setDrag({ side: "left", width }), []);
  const previewChat = useCallback((width: number) => setDrag({ side: "right", width }), []);
  const resetNav = useCallback(() => setNavWidth(NAV_DEFAULT), [setNavWidth]);
  const resetChat = useCallback(() => setChatWidth(CHAT_DEFAULT), [setChatWidth]);

  return {
    ...widths,
    kind,
    mobile,
    navOverlays,
    chatOverlays,
    navClosed: navDocked && navHidden,
    chatClosed: chatDocked && chatHidden,
    navDrawerWidth: navWidth,
    chatDrawerWidth: chatWidth,
    resizing: Boolean(drag),
    toggleFocus,
    openNav,
    closeNav,
    openChat,
    closeChat,
    stopResize,
    previewNav,
    previewChat,
    setNavWidth,
    setChatWidth,
    resetNav,
    resetChat,
  };
}
