const BOTTOM_PIN_THRESHOLD_PX = 40;
const FOLLOW_COOLDOWN_MS = 150;
const UPWARD_SCROLL_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);

type Panel = { scrollHeight: number; scrollTop: number; clientHeight: number };

export function beforePrepend(panel: HTMLElement) {
  // The leading tool group can merge into the previous page and lose its first step.
  const row = panel.querySelector<HTMLElement>(
    ".transcript-inner > :is(.message, .question-turn, .notice)[data-transcript-key]",
  );
  const height = panel.scrollHeight;
  const offset = () =>
    row ? row.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop : 0;
  const before = offset();
  return () => {
    const delta = row?.isConnected ? offset() - before : panel.scrollHeight - height;
    if (Math.abs(delta) >= 0.5) panel.scrollTop += delta;
  };
}

export function isPinnedToBottom(panel: Panel): boolean {
  return panel.scrollHeight - panel.scrollTop - panel.clientHeight <= BOTTOM_PIN_THRESHOLD_PX;
}

export function grewWhilePinned(panel: Panel, wasPinned: boolean, previousTop: number): boolean {
  return wasPinned && panel.scrollTop >= previousTop && !isPinnedToBottom(panel);
}

export function isScrollUpKey(key: string): boolean {
  return UPWARD_SCROLL_KEYS.has(key);
}

export function followCooledDown(lastScrollUpAt: number, now: number): boolean {
  return now - lastScrollUpAt > FOLLOW_COOLDOWN_MS;
}
