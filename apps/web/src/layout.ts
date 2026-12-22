const NARROW_MAX = 880;
const DRAWER_MAX = 1200;
const CENTER_MIN = 440;
const SPLIT_PANE_MIN = 360;
export const NAV_DEFAULT = 280;
export const NAV_MIN = 200;
export const NAV_MAX = 480;
const NAV_COLLAPSE_THRESHOLD = 150;
export const INSPECTOR_DEFAULT = 380;
export const INSPECTOR_MIN = 300;
export const INSPECTOR_MAX = 800;
const INSPECTOR_COLLAPSE_THRESHOLD = INSPECTOR_MIN - (NAV_MIN - NAV_COLLAPSE_THRESHOLD);
const SASH_DEAD_ZONE_PX = 4;

export type LayoutKind = "wide" | "drawer" | "compact" | "mobile";

export function layoutKind(viewportWidth: number, coarsePointer: boolean): LayoutKind {
  if (viewportWidth > DRAWER_MAX) return "wide";
  if (viewportWidth > NARROW_MAX) return "drawer";
  return coarsePointer ? "mobile" : "compact";
}

export function collapsesOnDrag(side: "left" | "right", width: number): boolean {
  return width < (side === "left" ? NAV_COLLAPSE_THRESHOLD : INSPECTOR_COLLAPSE_THRESHOLD);
}

export function isBeyondSashDeadZone(startX: number, clientX: number): boolean {
  return Math.abs(clientX - startX) >= SASH_DEAD_ZONE_PX;
}

function maxNavWidth(viewportWidth: number): number {
  return Math.max(NAV_MIN, Math.min(NAV_MAX, Math.floor(viewportWidth * 0.34)));
}

export function clampWidth(width: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(width)));
}

export function parseStoredWidth(value: string | null, fallback: number, min: number, max: number) {
  const width = Number(value);
  return Number.isFinite(width) && width > 0 ? clampWidth(width, min, max) : fallback;
}

export function parseStoredCollapsed(value: string | null): boolean {
  return value === "1";
}

export function resolveEffectivePanelWidths({
  viewportWidth,
  navWidth,
  inspectorWidth,
  navCollapsed,
  inspectorCollapsed,
}: {
  viewportWidth: number;
  navWidth: number;
  inspectorWidth: number;
  navCollapsed: boolean;
  inspectorCollapsed: boolean;
}) {
  const budget = Math.max(0, viewportWidth - CENTER_MIN);
  const navMax = Math.min(maxNavWidth(viewportWidth), budget);
  let nav = navCollapsed || viewportWidth <= NARROW_MAX ? 0 : clampWidth(navWidth, NAV_MIN, navMax);
  const inspectorDocked = !inspectorCollapsed && viewportWidth > DRAWER_MAX;
  let inspector = inspectorDocked ? clampWidth(inspectorWidth, INSPECTOR_MIN, INSPECTOR_MAX) : 0;

  if (inspectorDocked) {
    inspector = Math.max(INSPECTOR_MIN, Math.min(inspector, budget - nav));
    nav = Math.min(nav, budget - inspector);
  }

  return {
    nav,
    inspector,
    navMax: inspectorDocked ? Math.min(navMax, budget - INSPECTOR_MIN) : navMax,
    inspectorMax: Math.min(INSPECTOR_MAX, budget - nav),
  };
}

export function splitFits({
  viewportWidth,
  nav,
  inspector,
}: {
  viewportWidth: number;
  nav: number;
  inspector: number;
}): boolean {
  return viewportWidth - nav - inspector >= SPLIT_PANE_MIN * 2;
}
