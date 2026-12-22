const BOTTOM_PIN_THRESHOLD_PX = 40;
const FOLLOW_COOLDOWN_MS = 150;
const UPWARD_SCROLL_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);

type Panel = { scrollHeight: number; scrollTop: number; clientHeight: number };

export function isPinnedToBottom(panel: Panel): boolean {
  return panel.scrollHeight - panel.scrollTop - panel.clientHeight <= BOTTOM_PIN_THRESHOLD_PX;
}

// Content can grow between a scroll event and the frame that handles it.
export function grewWhilePinned(panel: Panel, wasPinned: boolean, previousTop: number): boolean {
  return wasPinned && panel.scrollTop >= previousTop && !isPinnedToBottom(panel);
}

export function isScrollUpKey(key: string): boolean {
  return UPWARD_SCROLL_KEYS.has(key);
}

export function followCooledDown(lastScrollUpAt: number, now: number): boolean {
  return now - lastScrollUpAt > FOLLOW_COOLDOWN_MS;
}
