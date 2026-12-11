export const MOBILE_MAX = 880;
export const DRAWER_MAX = 1200;
export const CENTER_MIN = 440;
export const NAV_DEFAULT = 252;
export const NAV_MIN = 212;
export const NAV_MAX = 400;
export const NAV_COLLAPSE_THRESHOLD = 150;
export const INSPECTOR_DEFAULT = 380;
export const INSPECTOR_MIN = 300;
export const INSPECTOR_MAX = 640;
const INSPECTOR_COLLAPSE_THRESHOLD = INSPECTOR_MIN - (NAV_MIN - NAV_COLLAPSE_THRESHOLD);
const SASH_DEAD_ZONE_PX = 4;

export function collapsesOnDrag(side: "left" | "right", width: number): boolean {
  return width < (side === "left" ? NAV_COLLAPSE_THRESHOLD : INSPECTOR_COLLAPSE_THRESHOLD);
}

export function isBeyondSashDeadZone(startX: number, clientX: number): boolean {
  return Math.abs(clientX - startX) >= SASH_DEAD_ZONE_PX;
}

export function maxNavWidth(viewportWidth: number): number {
  return Math.max(NAV_MIN, Math.min(NAV_MAX, Math.floor(viewportWidth * 0.34)));
}

export function computeNavMinWidth(titleWidth: number, viewportWidth: number): number {
  return Math.max(NAV_MIN, Math.min(maxNavWidth(viewportWidth), Math.ceil(titleWidth + 128)));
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
  titleWidth,
  navWidth,
  inspectorWidth,
  navCollapsed,
  inspectorCollapsed,
}: {
  viewportWidth: number;
  titleWidth: number;
  navWidth: number;
  inspectorWidth: number;
  navCollapsed: boolean;
  inspectorCollapsed: boolean;
}) {
  const budget = Math.max(0, viewportWidth - CENTER_MIN);
  const navMin = computeNavMinWidth(titleWidth, viewportWidth);
  const navMax = Math.min(maxNavWidth(viewportWidth), budget);
  let nav = navCollapsed || viewportWidth <= MOBILE_MAX ? 0 : clampWidth(navWidth, navMin, navMax);
  const inspectorDocked = !inspectorCollapsed && viewportWidth > DRAWER_MAX;
  let inspector = inspectorDocked ? clampWidth(inspectorWidth, INSPECTOR_MIN, INSPECTOR_MAX) : 0;

  if (inspectorDocked) {
    inspector = Math.max(INSPECTOR_MIN, Math.min(inspector, budget - nav));
    nav = Math.min(nav, budget - inspector);
  }

  return {
    nav,
    inspector,
    navMin,
    navMax: inspectorDocked ? Math.min(navMax, budget - INSPECTOR_MIN) : navMax,
    inspectorMax: Math.min(INSPECTOR_MAX, budget - nav),
  };
}
