const BOTTOM_PIN_THRESHOLD_PX = 40;
const FOLLOW_COOLDOWN_MS = 150;
const UPWARD_SCROLL_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);

export function isPinnedToBottom(panel: {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}): boolean {
  return panel.scrollHeight - panel.scrollTop - panel.clientHeight <= BOTTOM_PIN_THRESHOLD_PX;
}

export function isScrollUpKey(key: string): boolean {
  return UPWARD_SCROLL_KEYS.has(key);
}

export function followCooledDown(lastScrollUpAt: number, now: number): boolean {
  return now - lastScrollUpAt > FOLLOW_COOLDOWN_MS;
}
