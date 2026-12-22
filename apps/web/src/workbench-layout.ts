import { useCallback, useEffect, useState } from "react";
import {
  clampWidth,
  collapsesOnDrag,
  DRAWER_MAX,
  INSPECTOR_DEFAULT,
  INSPECTOR_MAX,
  INSPECTOR_MIN,
  MOBILE_MAX,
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

export function useWorkbenchLayout() {
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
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
  const [drag, setDrag] = useState<{ side: "left" | "right"; width: number }>();
  const mobile = viewportWidth <= MOBILE_MAX;
  const drawer = !mobile && viewportWidth <= DRAWER_MAX;
  const navClosed = !mobile && navCollapsed;
  const wide = !mobile && !drawer;
  const inspectorClosed = wide && inspectorCollapsed;
  const widths = resolveEffectivePanelWidths({
    viewportWidth,
    navWidth: drag?.side === "left" ? drag.width : navWidth,
    inspectorWidth: drag?.side === "right" ? drag.width : inspectorWidth,
    navCollapsed,
    inspectorCollapsed,
  });

  const { nav, inspector } = widths;
  const splitNow = !mobile && splitFits({ viewportWidth, nav, inspector });
  const splitAlone = !mobile && splitFits({ viewportWidth, nav, inspector: 0 });
  const split = splitWanted && splitNow;

  useEffect(() => {
    const resize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);

  const stopResize = useCallback(() => setDrag(undefined), []);
  const toggleNav = useCallback(() => setNavCollapsed((closed) => !closed), [setNavCollapsed]);

  const openInspector = useCallback(() => {
    if (wide) setInspectorCollapsed(false);
  }, [wide, setInspectorCollapsed]);

  const closeInspector = useCallback(() => {
    if (wide) setInspectorCollapsed(true);
  }, [wide, setInspectorCollapsed]);

  const openNav = useCallback(() => setNavCollapsed(false), [setNavCollapsed]);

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
    mobile,
    drawer,
    drawerWidth: inspectorWidth,
    resizing: Boolean(drag),
    navClosed,
    inspectorClosed,
    split,
    canSplit: splitAlone,
    toggleSplit,
    openNav,
    toggleNav,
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
