import { centerView, type Place, surfacePane } from "./place.ts";

const WIDE_MIN = 1040;
const DRAWER_MIN = 800;
const MOBILE_MAX = 880;
export const CENTER_MIN = 440;
export const NAV_DEFAULT = 240;
export const NAV_MIN = 200;
export const NAV_MAX = 480;
export const CHAT_DEFAULT = 460;
export const CHAT_MIN = 360;
const NAV_COLLAPSE_THRESHOLD = NAV_MIN - 50;
const CHAT_COLLAPSE_THRESHOLD = CHAT_MIN - 50;
const SASH_DEAD_ZONE_PX = 4;

export type LayoutKind = "wide" | "drawer" | "compact" | "mobile";
export type PaneFocus = { nav: boolean; chat: boolean } | null;

export function layoutKind(viewportWidth: number, coarsePointer: boolean): LayoutKind {
  if (viewportWidth >= WIDE_MIN) return "wide";
  if (coarsePointer && viewportWidth <= MOBILE_MAX) return "mobile";
  if (viewportWidth >= DRAWER_MIN) return "drawer";
  return "compact";
}

export function paneVisibility(
  kind: LayoutKind,
  place: Place,
  hidden: { nav: boolean; chat: boolean },
) {
  const mobile = kind === "mobile";
  const shown = centerView(place, mobile || !!place.file);
  const navOverlays = kind === "drawer" || kind === "compact";
  const chatOverlays = kind === "compact";
  const navClosed = mobile || navOverlays ? place.surface !== "sidebar" : hidden.nav;
  const chatClosed = mobile || chatOverlays ? surfacePane(place.surface) !== "chat" : hidden.chat;
  const drawer =
    navOverlays && !navClosed ? "left" : chatOverlays && !chatClosed ? "right" : undefined;
  return { shown, navOverlays, chatOverlays, navClosed, chatClosed, drawer } as const;
}

export function collapsesOnDrag(side: "left" | "right", width: number): boolean {
  return width < (side === "left" ? NAV_COLLAPSE_THRESHOLD : CHAT_COLLAPSE_THRESHOLD);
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

export function parseStoredWidth(
  value: string | null,
  fallback: number,
  min: number,
  max: number,
): number {
  const width = Number(value);
  return Number.isFinite(width) && width > 0 ? clampWidth(width, min, max) : fallback;
}

export function parseNavWidth(value: string | null): number {
  return parseStoredWidth(value, NAV_DEFAULT, NAV_MIN, NAV_MAX);
}

export function parseChatWidth(value: string | null): number {
  return parseStoredWidth(value, CHAT_DEFAULT, CHAT_MIN, Number.POSITIVE_INFINITY);
}

export function parseStoredCollapsed(value: string | null): boolean {
  return value === "1";
}

export function resolveWidthCommit(
  side: "left" | "right",
  width: number,
  dragged: boolean,
  max: number,
): { collapse: true } | { collapse: false; width: number } {
  if (dragged && collapsesOnDrag(side, width)) return { collapse: true };
  const min = side === "left" ? NAV_MIN : CHAT_MIN;
  return { collapse: false, width: clampWidth(width, min, max) };
}

export function nextPaneFocus(current: PaneFocus): PaneFocus {
  return current?.nav && current.chat ? null : { nav: true, chat: true };
}

export function revealPaneInFocus(current: PaneFocus, side: "left" | "right"): PaneFocus {
  if (!current) return current;
  return side === "left" ? { ...current, nav: false } : { ...current, chat: false };
}

export function resolveEffectivePanelWidths({
  viewportWidth,
  kind,
  navWidth,
  chatWidth,
  navCollapsed,
  chatCollapsed,
}: {
  viewportWidth: number;
  kind: LayoutKind;
  navWidth: number;
  chatWidth: number;
  navCollapsed: boolean;
  chatCollapsed: boolean;
}) {
  const budget = Math.max(0, viewportWidth - CENTER_MIN);
  const navDocked = kind === "wide";
  const chatDocked = kind === "wide" || kind === "drawer";
  const navMax = Math.max(
    NAV_MIN,
    Math.min(maxNavWidth(viewportWidth), budget - (chatDocked && !chatCollapsed ? CHAT_MIN : 0)),
  );
  const nav = navDocked && !navCollapsed ? clampWidth(navWidth, NAV_MIN, navMax) : 0;
  const chatMax = Math.max(CHAT_MIN, budget - nav);
  const chat = chatDocked && !chatCollapsed ? clampWidth(chatWidth, CHAT_MIN, chatMax) : 0;

  return { nav, chat, navMax, chatMax };
}
