import { useCallback, useEffect, useState } from "react";

export const PROJECT_RAIL_WIDTH = 56;
export const SIDE_DRAWER_BP = 760;
export const RAIL_DRAWER_BP = 1200;
export const MAIN_MIN_WIDTH = 440;

export const NAV_DEFAULT = 248;
export const NAV_MIN = 200;
export const NAV_MAX = 360;
export const INSPECTOR_DEFAULT = 388;
export const INSPECTOR_MIN = 300;
export const INSPECTOR_MAX = 620;

function readNum(key: string, fallback: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    const n = raw ? Number(raw) : Number.NaN;
    return Number.isFinite(n) && n > 0 ? n : fallback;
  } catch {
    return fallback;
  }
}

function readBool(key: string, fallback: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === "1") return true;
    if (raw === "0") return false;
    return fallback;
  } catch {
    return fallback;
  }
}

function writePref(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {}
}

function currentViewportWidth(): number {
  return typeof window !== "undefined" ? window.innerWidth : 1440;
}

export function isSideDrawerViewport(viewportWidth: number): boolean {
  return viewportWidth <= SIDE_DRAWER_BP;
}

export function isRailDrawerViewport(viewportWidth: number): boolean {
  return viewportWidth <= RAIL_DRAWER_BP;
}

export function clampSide(w: number, viewportWidth = currentViewportWidth()): number {
  const usable = Math.max(NAV_MIN, viewportWidth - PROJECT_RAIL_WIDTH);
  const maxByViewport = Math.max(NAV_MIN, Math.floor(usable * 0.34));
  return Math.max(NAV_MIN, Math.min(NAV_MAX, maxByViewport, Math.round(w)));
}

export function clampRail(
  w: number,
  viewportWidth = currentViewportWidth(),
  dockedSideWidth = 0,
): number {
  const usable = viewportWidth - PROJECT_RAIL_WIDTH;
  const maxByViewport = Math.max(
    INSPECTOR_MIN,
    Math.min(Math.floor(usable * 0.44), usable - dockedSideWidth - MAIN_MIN_WIDTH),
  );
  return Math.max(INSPECTOR_MIN, Math.min(INSPECTOR_MAX, maxByViewport, Math.round(w)));
}

export function resolveEffectivePanelWidths({
  sideWidth,
  railWidth,
  sideCollapsed,
  railCollapsed,
  withRail,
  viewportWidth,
}: {
  readonly sideWidth: number;
  readonly railWidth: number;
  readonly sideCollapsed: boolean;
  readonly railCollapsed: boolean;
  readonly withRail: boolean;
  readonly viewportWidth: number;
}): { readonly effectiveSideWidth: number; readonly effectiveRailWidth: number } {
  const usable = Math.max(MAIN_MIN_WIDTH, viewportWidth - PROJECT_RAIL_WIDTH);
  const sideDocked = !isSideDrawerViewport(viewportWidth) && !sideCollapsed;
  const railDocked = withRail && !isRailDrawerViewport(viewportWidth) && !railCollapsed;

  let effectiveSideWidth = clampSide(sideWidth, viewportWidth);
  let effectiveRailWidth = clampRail(railWidth, viewportWidth, sideDocked ? effectiveSideWidth : 0);

  if (sideDocked && railDocked) {
    const available = Math.max(NAV_MIN + INSPECTOR_MIN, usable - MAIN_MIN_WIDTH);
    const total = effectiveSideWidth + effectiveRailWidth;
    if (total > available) {
      const overflow = total - available;
      const railReducible = Math.max(0, effectiveRailWidth - INSPECTOR_MIN);
      const railCut = Math.min(overflow, railReducible);
      effectiveRailWidth -= railCut;
      const remaining = overflow - railCut;
      if (remaining > 0) {
        effectiveSideWidth = Math.max(NAV_MIN, effectiveSideWidth - remaining);
      }
    }
  }

  return { effectiveSideWidth, effectiveRailWidth };
}

export type WorkbenchLayoutState = {
  readonly navWidth: number;
  readonly inspectorWidth: number;
  readonly effectiveNavWidth: number;
  readonly effectiveInspectorWidth: number;
  readonly navCollapsed: boolean;
  readonly navDrawerMode: boolean;
  readonly inspectorDrawerMode: boolean;
  readonly navDrawerOpen: boolean;
  readonly setNavWidth: (w: number) => void;
  readonly setInspectorWidth: (w: number) => void;
  readonly resetNavWidth: () => void;
  readonly resetInspectorWidth: () => void;
  readonly toggleNav: () => void;
  readonly closeNavDrawer: () => void;
};

export function useWorkbenchLayout(inspectorOpen: boolean): WorkbenchLayoutState {
  const [viewportWidth, setViewportWidth] = useState(currentViewportWidth);
  const [navWidth, setNavWidthState] = useState(() =>
    clampSide(readNum("eevee.navW", NAV_DEFAULT)),
  );
  const [inspectorWidth, setInspectorWidthState] = useState(() =>
    clampRail(readNum("eevee.inspectorW", INSPECTOR_DEFAULT)),
  );
  const [navCollapsed, setNavCollapsed] = useState(() => readBool("eevee.navCollapsed", false));
  const [navDrawerOpen, setNavDrawerOpen] = useState(false);

  useEffect(() => {
    const onResize = () => {
      const width = window.innerWidth;
      setViewportWidth(width);
      if (!isSideDrawerViewport(width)) setNavDrawerOpen(false);
    };
    window.addEventListener("resize", onResize, { passive: true });
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const navDrawerMode = isSideDrawerViewport(viewportWidth);
  const inspectorDrawerMode = isRailDrawerViewport(viewportWidth);

  const { effectiveSideWidth, effectiveRailWidth } = resolveEffectivePanelWidths({
    sideWidth: navWidth,
    railWidth: inspectorWidth,
    sideCollapsed: navCollapsed,
    railCollapsed: !inspectorOpen,
    withRail: inspectorOpen,
    viewportWidth,
  });

  const setNavWidth = useCallback((w: number) => {
    const clamped = clampSide(w);
    setNavWidthState(clamped);
    writePref("eevee.navW", String(clamped));
  }, []);

  const setInspectorWidth = useCallback(
    (w: number) => {
      const dockedNav = !isSideDrawerViewport(window.innerWidth) && !navCollapsed ? navWidth : 0;
      const clamped = clampRail(w, window.innerWidth, dockedNav);
      setInspectorWidthState(clamped);
      writePref("eevee.inspectorW", String(clamped));
    },
    [navCollapsed, navWidth],
  );

  const resetNavWidth = useCallback(() => setNavWidth(NAV_DEFAULT), [setNavWidth]);
  const resetInspectorWidth = useCallback(
    () => setInspectorWidth(INSPECTOR_DEFAULT),
    [setInspectorWidth],
  );

  const toggleNav = useCallback(() => {
    if (isSideDrawerViewport(window.innerWidth)) {
      setNavDrawerOpen((prev) => !prev);
      return;
    }
    setNavCollapsed((prev) => {
      const next = !prev;
      writePref("eevee.navCollapsed", next ? "1" : "0");
      return next;
    });
  }, []);

  const closeNavDrawer = useCallback(() => setNavDrawerOpen(false), []);

  return {
    navWidth,
    inspectorWidth,
    effectiveNavWidth: effectiveSideWidth,
    effectiveInspectorWidth: effectiveRailWidth,
    navCollapsed,
    navDrawerMode,
    inspectorDrawerMode,
    navDrawerOpen,
    setNavWidth,
    setInspectorWidth,
    resetNavWidth,
    resetInspectorWidth,
    toggleNav,
    closeNavDrawer,
  };
}
