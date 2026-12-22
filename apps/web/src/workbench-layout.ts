import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import {
  clampWidth,
  collapsesOnDrag,
  INSPECTOR_DEFAULT,
  INSPECTOR_MAX,
  INSPECTOR_MIN,
  layoutKind,
  NAV_DEFAULT,
  NAV_MAX,
  NAV_MIN,
  parseStoredCollapsed,
  parseStoredWidth,
  resolveEffectivePanelWidths,
  splitFits,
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
const parseNav = (value: string | null) => parseStoredWidth(value, NAV_DEFAULT, NAV_MIN, NAV_MAX);
const parseInspector = (value: string | null) =>
  parseStoredWidth(value, INSPECTOR_DEFAULT, INSPECTOR_MIN, INSPECTOR_MAX);

function readScreen() {
  const viewportWidth = window.innerWidth;
  const coarsePointer = window.matchMedia("(pointer: coarse)").matches;
  return { viewportWidth, kind: layoutKind(viewportWidth, coarsePointer) };
}

export function useWorkbenchLayout() {
  const [{ viewportWidth, kind }, setScreen] = useState(readScreen);
  const [navWidth, setNavWidth] = usePreference("eevee:nav-width", parseNav, widthString);
  const [inspectorWidth, setInspectorWidth] = usePreference(
    "eevee:inspector-width",
    parseInspector,
    widthString,
  );
  const [navCollapsed, setNavCollapsed] = usePreference(
    "eevee:nav-collapsed",
    parseStoredCollapsed,
    collapsedString,
  );
  const [inspectorCollapsed, setInspectorCollapsed] = usePreference(
    "eevee:inspector-collapsed",
    parseStoredCollapsed,
    collapsedString,
  );
  const [splitWanted, setSplitWanted] = usePreference(
    "eevee:center-split",
    parseStoredCollapsed,
    collapsedString,
  );
  const [focused, setFocused] = useState(false);
  const [drag, setDrag] = useState<{ side: "left" | "right"; width: number }>();
  const mobile = kind === "mobile";
  const wide = kind === "wide";
  const navHidden = navCollapsed || focused;
  const inspectorHidden = inspectorCollapsed || focused;
  const navClosed = !mobile && navHidden;
  const inspectorClosed = wide && inspectorHidden;
  const widths = resolveEffectivePanelWidths({
    viewportWidth,
    navWidth: drag?.side === "left" ? drag.width : navWidth,
    inspectorWidth: drag?.side === "right" ? drag.width : inspectorWidth,
    navCollapsed: navHidden,
    inspectorCollapsed: inspectorHidden,
  });

  const { nav, inspector } = widths;
  const splitNow = !mobile && splitFits({ viewportWidth, nav, inspector });
  const splitAlone = !mobile && splitFits({ viewportWidth, nav, inspector: 0 });
  const split = splitWanted && splitNow;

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

  const openInspector = useCallback(() => {
    if (!wide) return;
    setFocused(false);
    setInspectorCollapsed(false);
  }, [wide, setInspectorCollapsed]);

  const closeInspector = useCallback(() => {
    if (wide) setInspectorCollapsed(true);
  }, [wide, setInspectorCollapsed]);

  const openNav = useCallback(() => {
    setFocused(false);
    setNavCollapsed(false);
  }, [setNavCollapsed]);
  const toggleFocus = useCallback(() => setFocused((current) => !current), []);
  const closeNav = useCallback(() => setNavCollapsed(true), [setNavCollapsed]);

  const toggleSplit = useCallback(() => {
    if (!split && !splitNow) setInspectorCollapsed(true);
    setSplitWanted(!split);
  }, [split, splitNow, setInspectorCollapsed, setSplitWanted]);

  const previewNav = useCallback((width: number) => setDrag({ side: "left", width }), []);
  const previewInspector = useCallback((width: number) => setDrag({ side: "right", width }), []);
  const resetNav = useCallback(() => setNavWidth(NAV_DEFAULT), [setNavWidth]);
  const resetInspector = useCallback(
    () => setInspectorWidth(INSPECTOR_DEFAULT),
    [setInspectorWidth],
  );

  return {
    ...widths,
    kind,
    mobile,
    boardOverlays: kind === "drawer" || kind === "compact",
    navDrawerWidth: navWidth,
    boardDrawerWidth: inspectorWidth,
    resizing: Boolean(drag),
    navClosed,
    inspectorClosed,
    split,
    canSplit: splitAlone,
    toggleSplit,
    toggleFocus,
    openNav,
    closeNav,
    openInspector,
    closeInspector,
    stopResize,
    previewNav,
    previewInspector,
    commitNav: (width: number, dragged: boolean) => {
      if (dragged && collapsesOnDrag("left", width)) setNavCollapsed(true);
      else setNavWidth(clampWidth(width, NAV_MIN, widths.navMax));
    },
    commitInspector: (width: number, dragged: boolean) => {
      if (dragged && collapsesOnDrag("right", width)) setInspectorCollapsed(true);
      else setInspectorWidth(clampWidth(width, INSPECTOR_MIN, widths.inspectorMax));
    },
    resetNav,
    resetInspector,
  };
}
